package handlers

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
	for _, field := range []string{"id", "state", "name", "kind", "device_token_hint", "last_seen_at", "online", "subdomain"} {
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
	assertLinkedWithoutCredential(t, d, devID, accountID, wantRemote{
		"Kitchen Luna", "kitchen-luna", "tun_kitchen", "sealed_kitchen", 8123,
	})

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

// A window that cannot be closed now must not turn the account list into a 500.
// The list serves what it can read; the expired window simply shows as closed.
func TestAccountDevicesServeTheListWhenClosingLapsedWindowFails(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "devices-close-fail@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	pairingID := accountStartPairing(t, acctH, devH, cookie, uid)
	expirePairing(t, d, pairingID)

	// Fail every devices UPDATE, as a busy or broken write would.
	if _, err := d.DB.Exec(`CREATE TRIGGER devices_close_fails BEFORE UPDATE ON devices
BEGIN SELECT RAISE(ABORT, 'close failed'); END`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = d.DB.Exec(`DROP TRIGGER IF EXISTS devices_close_fails`) })

	item := listedDevice(t, accountDevices(t, acctH, cookie), devID)
	if item == nil {
		t.Fatal("device missing from the list while its window could not be closed")
	}
	if item["state"] != "pairing" {
		t.Fatalf("unclosed window state=%v, want the stored pairing state", item["state"])
	}
	if item["pairing_id"] != "" || item["pairing_reopen"] != false {
		t.Fatalf("expired window offered as open: %v/%v", item["pairing_id"], item["pairing_reopen"])
	}
}

// The close transaction locks devices in the order this query returns them, so
// two accounts-listing requests cannot deadlock by taking them in row order.
func TestLapsedPairingDeviceIDsOrderByDeviceID(t *testing.T) {
	d := testDeps(t)
	now := time.Now().Unix()
	if _, err := d.DB.Exec(`INSERT INTO accounts (id, email, password_hash, created_at)
VALUES ('acct_order', 'order@b.co', 'hash', ?)`, now); err != nil {
		t.Fatal(err)
	}
	// Inserted in the opposite order, so a rowid-ordered scan would differ.
	for _, id := range []string{"dev_zulu", "dev_alpha"} {
		if _, err := d.DB.Exec(`INSERT INTO devices (id, account_id, device_token_hash, state, kind, local_port, created_at)
VALUES (?, 'acct_order', ?, 'pairing', 'official', 8090, ?)`, id, "hash_"+id, now); err != nil {
			t.Fatal(err)
		}
		if _, err := d.DB.Exec(`INSERT INTO device_pairings (id, device_id, account_id, reopen, created_at, expires_at)
VALUES (?, ?, 'acct_order', 0, ?, ?)`, "pair_"+id, id, now-10, now-1); err != nil {
			t.Fatal(err)
		}
	}

	ids, err := lapsedPairingDeviceIDs(d.DB, "acct_order", now)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || ids[0] != "dev_alpha" || ids[1] != "dev_zulu" {
		t.Fatalf("lapsed ids = %v, want dev_alpha then dev_zulu", ids)
	}
}

// A lapsed reopen leaves a bound, linked Luna with no usable credential and no
// open window. GET /api/v1/account/devices reports needs_reconnect=true, never
// online, keeps every existing field plus the account link, name, address,
// tunnel, and local port, and exposes no pairing. A bound Luna with a
// credential is healthy, and one inside a live reopen window is pairing.
func TestAccountDevicesNeedsReconnectAfterLapsedReopen(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "needs-reconnect@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	pairDeviceForAccount(t, acctH, devH, cookie, uid)
	accountID := accountIDForEmail(t, d, email)
	insertDeviceRemoteDetails(t, d, devID, "Kitchen Luna", "kitchen-luna", "tun_kitchen", "sealed_kitchen", 8123)

	listDevices := func() []map[string]any {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/account/devices", nil)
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

	// A bound Luna with a usable credential is not waiting to reconnect.
	item := listedDevice(t, listDevices(), devID)
	if item == nil {
		t.Fatal("bound device missing from the account list")
	}
	if item["needs_reconnect"] != false {
		t.Fatalf("bound device with credential needs_reconnect=%v, want false", item["needs_reconnect"])
	}

	// Inside a live reopen window the Luna is pairing, not needing reconnect.
	reopenID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	item = listedDevice(t, listDevices(), devID)
	if item == nil {
		t.Fatal("reopened device missing from the account list")
	}
	if item["state"] != "pairing" {
		t.Fatalf("live reopen state=%v, want pairing", item["state"])
	}
	if item["needs_reconnect"] != false {
		t.Fatalf("live reopen needs_reconnect=%v, want false", item["needs_reconnect"])
	}
	if item["pairing_id"] != reopenID || item["pairing_reopen"] != true {
		t.Fatalf("live reopen window=%v/%v, want %q/true", item["pairing_id"], item["pairing_reopen"], reopenID)
	}
	if item["online"] != false {
		t.Fatalf("pairing device online=%v, want false", item["online"])
	}

	// Let the window lapse unclaimed: bound, linked, no credential, no window.
	expirePairing(t, d, reopenID)
	item = listedDevice(t, listDevices(), devID)
	if item == nil {
		t.Fatal("lapsed reopen disappeared from the account list")
	}
	if item["state"] != "bound" {
		t.Fatalf("lapsed reopen state=%v, want bound", item["state"])
	}
	if item["needs_reconnect"] != true {
		t.Fatalf("lapsed reopen needs_reconnect=%v, want true: %v", item["needs_reconnect"], item)
	}
	if item["online"] != false {
		t.Fatalf("needs_reconnect device online=%v, want false", item["online"])
	}
	if item["pairing_id"] != "" || item["pairing_reopen"] != false {
		t.Fatalf("closed window still exposed: %v/%v", item["pairing_id"], item["pairing_reopen"])
	}
	// Keep every existing field, and nothing was cleared by the lapse.
	for _, field := range []string{"id", "state", "name", "kind", "device_token_hint", "last_seen_at", "online", "subdomain", "pairing_id", "pairing_reopen", "needs_reconnect"} {
		if _, ok := item[field]; !ok {
			t.Fatalf("device list lost field %q: %v", field, item)
		}
	}
	if item["name"] != "Kitchen Luna" || item["subdomain"] != "kitchen-luna" {
		t.Fatalf("lapsed reopen lost details: %v", item)
	}
	var linkedAccount, name, subdomain, tunnelID, tunnelToken sql.NullString
	var localPort int
	if err := d.DB.QueryRow(`SELECT account_id, name, subdomain, tunnel_id, tunnel_token, local_port FROM devices WHERE id = ?`, devID).
		Scan(&linkedAccount, &name, &subdomain, &tunnelID, &tunnelToken, &localPort); err != nil {
		t.Fatal(err)
	}
	if !linkedAccount.Valid || linkedAccount.String != accountID {
		t.Fatalf("lapsed reopen account_id=%v, want %q", linkedAccount, accountID)
	}
	if name.String != "Kitchen Luna" || subdomain.String != "kitchen-luna" {
		t.Fatalf("lapsed reopen name=%q subdomain=%q", name.String, subdomain.String)
	}
	if !tunnelID.Valid || tunnelID.String != "tun_kitchen" {
		t.Fatalf("lapsed reopen tunnel_id=%v, want tun_kitchen", tunnelID)
	}
	if !tunnelToken.Valid || tunnelToken.String != "sealed_kitchen" {
		t.Fatalf("lapsed reopen tunnel=%v, want sealed_kitchen", tunnelToken)
	}
	if localPort != 8123 {
		t.Fatalf("lapsed reopen local_port=%d, want 8123", localPort)
	}
	// The lapsed row stays for the status poll, but no window is live.
	var pairingRows int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ? AND expires_at > ?`, devID, time.Now().Unix()).Scan(&pairingRows); err != nil || pairingRows != 0 {
		t.Fatalf("live pairing rows=%d err=%v, want 0", pairingRows, err)
	}
}
