package handlers

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// domainChangeFixture registers, verifies and binds one account with one Luna.
func domainChangeFixture(t *testing.T, email string) (AccountHandler, DeviceHandler, *http.Cookie, string, string) {
	t.Helper()
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	_, uid := mintDevice(t, d, "official")
	devID, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	return acctH, devH, cookie, devID, token
}

func setAddress(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, devID, name string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/devices/"+devID+"/domain", bytes.NewBufferString(`{"subdomain":"`+name+`"}`))
	req.AddCookie(cookie)
	req = withChiParam(req, "deviceID", devID)
	return withVerifiedAccount(acctH, devH.SetDomain, req)
}

// Every address change deletes and recreates Cloudflare tunnels and DNS records
// on the one credential pair every Luna shares, so a Luna gets one change a
// week. Choosing the first address is setup and stays free.
func TestDomainChangesAreLimitedPerLuna(t *testing.T) {
	acctH, devH, cookie, devID, _ := domainChangeFixture(t, "domain-limit@b.co")

	if rec := setAddress(t, acctH, devH, cookie, devID, "firstbox"); rec.Code != http.StatusCreated {
		t.Fatalf("first address %d %s", rec.Code, rec.Body.String())
	} else if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("domain cache control=%q", rec.Header().Get("Cache-Control"))
	}
	if rec := setAddress(t, acctH, devH, cookie, devID, "box0"); rec.Code != http.StatusCreated {
		t.Fatalf("first change %d %s", rec.Code, rec.Body.String())
	}
	blocked := setAddress(t, acctH, devH, cookie, devID, "box1")
	if blocked.Code != http.StatusTooManyRequests {
		t.Fatalf("over the limit %d %s", blocked.Code, blocked.Body.String())
	}
	if !strings.Contains(blocked.Body.String(), "changed less than a week ago") {
		t.Fatalf("plain sentence missing: %s", blocked.Body.String())
	}
	// Asking for the address it already has is not a change and still answers.
	if rec := setAddress(t, acctH, devH, cookie, devID, "box0"); rec.Code != http.StatusOK {
		t.Fatalf("same address %d %s", rec.Code, rec.Body.String())
	}
}

// The Luna's own POST /domain spends the same per-Luna budget, and a second
// Luna on the account keeps its own budget.
func TestLunaDomainChangesUseTheLunaBudget(t *testing.T) {
	acctH, devH, cookie, devID, token := domainChangeFixture(t, "luna-domain-limit@b.co")
	if rec := setAddress(t, acctH, devH, cookie, devID, "firstbox"); rec.Code != http.StatusCreated {
		t.Fatalf("first address %d %s", rec.Code, rec.Body.String())
	}
	change := func(token, name string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/domain", bytes.NewBufferString(`{"subdomain":"`+name+`"}`))
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		devH.DeviceAuth(http.HandlerFunc(devH.Domain)).ServeHTTP(rec, req)
		return rec
	}
	if rec := change(token, "box0"); rec.Code != http.StatusOK {
		t.Fatalf("first change %d %s", rec.Code, rec.Body.String())
	}
	blocked := change(token, "box1")
	if blocked.Code != http.StatusTooManyRequests {
		t.Fatalf("over the limit %d %s", blocked.Code, blocked.Body.String())
	}
	if !strings.Contains(blocked.Body.String(), "changed less than a week ago") {
		t.Fatalf("plain sentence missing: %s", blocked.Body.String())
	}

	// A second Luna pairs onto the same account and keeps its own weekly budget.
	_, uid := mintDevice(t, devH.Deps, "official")
	secondID, token2 := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	if rec := setAddress(t, acctH, devH, cookie, secondID, "secondbox"); rec.Code != http.StatusCreated {
		t.Fatalf("second Luna first address %d %s", rec.Code, rec.Body.String())
	}
	if rec := change(token2, "secondbox0"); rec.Code != http.StatusOK {
		t.Fatalf("second Luna first change %d %s", rec.Code, rec.Body.String())
	}
}
