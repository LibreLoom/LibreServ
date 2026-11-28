package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func accountDevices(t *testing.T, acctH AccountHandler, cookie *http.Cookie) []map[string]any {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/account/devices", nil)
	req.AddCookie(cookie)
	rec := withVerifiedAccount(acctH, acctH.Devices, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list devices %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Devices []map[string]any `json:"devices"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Devices
}

func listedDevice(t *testing.T, devices []map[string]any, deviceID string) map[string]any {
	t.Helper()
	for _, item := range devices {
		if id, _ := item["id"].(string); id == deviceID {
			return item
		}
	}
	return nil
}

func accountStartPairing(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, deviceToken string) string {
	t.Helper()
	rec := startPairRequest(t, acctH, devH, cookie, deviceToken)
	if rec.Code != http.StatusOK {
		t.Fatalf("start pair %d %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	id, _ := out["pairing_id"].(string)
	if id == "" {
		t.Fatalf("missing pairing id: %v", out)
	}
	return id
}

// The account page needs the open window's id to cancel it, and whether the
// window was a reopen, which keeps the Luna linked when it is cancelled.
func TestAccountDevicesExposeThePairingWindow(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "devices-window@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")

	freshID := accountStartPairing(t, acctH, devH, cookie, uid)
	item := listedDevice(t, accountDevices(t, acctH, cookie), devID)
	if item == nil {
		t.Fatal("pairing device missing from the account list")
	}
	if item["pairing_id"] != freshID || item["pairing_reopen"] != false {
		t.Fatalf("fresh window exposed as %v/%v, want %q/false", item["pairing_id"], item["pairing_reopen"], freshID)
	}
	if item["state"] != "pairing" {
		t.Fatalf("fresh window state=%v", item["state"])
	}
	for _, field := range []string{"id", "state", "name", "kind", "code_hint", "last_seen_at", "online", "subdomain"} {
		if _, ok := item[field]; !ok {
			t.Fatalf("device list lost field %q: %v", field, item)
		}
	}

	pairDeviceForAccount(t, acctH, devH, cookie, uid)
	insertDeviceRemoteDetails(t, d, devID, "Kitchen Luna", "kitchen-luna", "tun_kitchen", "sealed_kitchen", 8123)
	reopenID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	item = listedDevice(t, accountDevices(t, acctH, cookie), devID)
	if item == nil {
		t.Fatal("reopened device missing from the account list")
	}
	if item["pairing_id"] != reopenID || item["pairing_reopen"] != true {
		t.Fatalf("reopen window exposed as %v/%v, want %q/true", item["pairing_id"], item["pairing_reopen"], reopenID)
	}
	if item["name"] != "Kitchen Luna" || item["subdomain"] != "kitchen-luna" {
		t.Fatalf("reopen list lost details: %v", item)
	}
}

// A reopen that lapses with nobody polling must not sit in "pairing" forever.
// Loading the account list closes it and keeps the link and details, while the
// attempt row stays for the status poll.
func TestAccountDevicesCloseLapsedReopenWindow(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "devices-lapsed@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	pairDeviceForAccount(t, acctH, devH, cookie, uid)
	accountID := accountIDForEmail(t, d, email)
	insertDeviceRemoteDetails(t, d, devID, "Kitchen Luna", "kitchen-luna", "tun_kitchen", "sealed_kitchen", 8123)
	pairingID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	expirePairing(t, d, pairingID)

	item := listedDevice(t, accountDevices(t, acctH, cookie), devID)
	if item == nil {
		t.Fatal("lapsed reopen disappeared from the account list")
	}
	if item["state"] != "bound" {
		t.Fatalf("lapsed reopen state=%v, want bound", item["state"])
	}
	if item["pairing_id"] != "" || item["pairing_reopen"] != false {
		t.Fatalf("closed window still exposed: %v/%v", item["pairing_id"], item["pairing_reopen"])
	}
	if item["name"] != "Kitchen Luna" || item["subdomain"] != "kitchen-luna" {
		t.Fatalf("lapsed reopen list lost details: %v", item)
	}
	assertLinkedWithoutCredential(t, d, devID, accountID)

	// The row stays so the open pairing tab keeps hearing "expired", not a 404.
	rec := pairingStatusRequest(t, acctH, devH, cookie, pairingID)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"expired"`) {
		t.Fatalf("status after the list closed the window: %d %s", rec.Code, rec.Body.String())
	}
	var rows int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE id = ?`, pairingID).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("expired reopen row=%d err=%v", rows, err)
	}
}

// A fresh attempt that lapses is unlinked as before and leaves the list.
func TestAccountDevicesCloseLapsedFreshWindow(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "devices-lapsed-fresh@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	pairingID := accountStartPairing(t, acctH, devH, cookie, uid)
	expirePairing(t, d, pairingID)

	if item := listedDevice(t, accountDevices(t, acctH, cookie), devID); item != nil {
		t.Fatalf("lapsed fresh attempt still listed: %v", item)
	}
	var state, name string
	var accountID interface{}
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(name,''), account_id FROM devices WHERE id = ?`, devID).
		Scan(&state, &name, &accountID); err != nil {
		t.Fatal(err)
	}
	if accountID != nil {
		t.Fatalf("lapsed fresh attempt kept account %v", accountID)
	}
	if state != "unbound" || name != "" {
		t.Fatalf("lapsed fresh attempt: state=%q name=%q", state, name)
	}
	var rows int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ?`, devID).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("lapsed fresh attempt left %d pairing rows (err=%v)", rows, err)
	}
}
