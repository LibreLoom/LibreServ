package handlers

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// One account binds several Lunas. Each gets its own entry, and setup progress
// written for one Luna never advances or rewinds another's.
func TestAccountBindsSeveralLunasWithSeparateSetupProgress(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	obH := OnboardingHandler{Deps: d}
	const email = "multi@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)

	_, tokenOne := mintDevice(t, d, "official")
	_, tokenTwo := mintDevice(t, d, "official")
	devOne, _ := pairDeviceForAccount(t, acctH, devH, cookie, tokenOne)
	devTwo, _ := pairDeviceForAccount(t, acctH, devH, cookie, tokenTwo)

	statusOf := func(deviceID string) map[string]any {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/onboarding/status?device_id="+deviceID, nil)
		req.AddCookie(cookie)
		rec := withVerifiedAccount(acctH, obH.Status, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %s: %d %s", deviceID, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	setStep := func(deviceID, step string) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"device_id": deviceID, "step": step})
		req := httptest.NewRequest(http.MethodPost, "/onboarding/progress", bytes.NewReader(body))
		req.AddCookie(cookie)
		rec := withVerifiedAccount(acctH, obH.SetOnboardingProgress, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("set progress %s %s: %d %s", deviceID, step, rec.Code, rec.Body.String())
		}
	}

	setStep(devOne, "domain")
	setStep(devTwo, "backup")

	one := statusOf(devOne)
	two := statusOf(devTwo)
	if one["step"] != "domain" || two["step"] != "backup" {
		t.Fatalf("setup progress leaked between Lunas: one=%v two=%v", one, two)
	}
	if one["device_id"] != devOne || two["device_id"] != devTwo {
		t.Fatalf("status named the wrong device: one=%v two=%v", one, two)
	}
	entryOne, _ := one["entry_id"].(string)
	entryTwo, _ := two["entry_id"].(string)
	if entryOne == "" || entryTwo == "" || entryOne == entryTwo {
		t.Fatalf("entries not distinct: %q %q", entryOne, entryTwo)
	}

	// Me lists both Lunas with their own steps.
	meReq := httptest.NewRequest(http.MethodGet, "/account/me", nil)
	meReq.AddCookie(cookie)
	meRec := withVerifiedAccount(acctH, acctH.Me, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("me %d %s", meRec.Code, meRec.Body.String())
	}
	var me struct {
		Lunas []struct {
			EntryID  string `json:"entry_id"`
			DeviceID string `json:"device_id"`
			Step     string `json:"onboarding_step"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(meRec.Body.Bytes(), &me); err != nil {
		t.Fatal(err)
	}
	steps := map[string]string{}
	for _, l := range me.Lunas {
		steps[l.DeviceID] = l.Step
	}
	if steps[devOne] != "domain" || steps[devTwo] != "backup" {
		t.Fatalf("me lunas steps %v (devOne=%s devTwo=%s)", steps, devOne, devTwo)
	}
}

// The address-change budget is one per Luna per week: spending it on one Luna
// leaves another Luna's budget untouched.
func TestDomainChangeBudgetIsPerLuna(t *testing.T) {
	d := testDeps(t)
	if !allowDomainChange(d.DB, "dev_one") {
		t.Fatal("first change for dev_one must be allowed")
	}
	if allowDomainChange(d.DB, "dev_one") {
		t.Fatal("second change for dev_one inside the week must be refused")
	}
	if !allowDomainChange(d.DB, "dev_two") {
		t.Fatal("dev_two keeps its own budget after dev_one spent its")
	}
}
