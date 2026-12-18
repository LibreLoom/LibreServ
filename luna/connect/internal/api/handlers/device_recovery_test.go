package handlers

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

func reopenPairingRequest(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, deviceID, password string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/devices/"+deviceID+"/reopen-pairing", bytes.NewReader(body))
	req.AddCookie(cookie)
	req = withChiParam(req, "deviceID", deviceID)
	return withVerifiedAccount(acctH, devH.ReopenPairing, req)
}

func reopenPairingID(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("reopen pairing %d %s", rec.Code, rec.Body.String())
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

// assertDeviceBearerAccepted only runs the credential middleware, so it proves
// the token without touching the tunnel or DNS of the test device.
func assertDeviceBearerAccepted(t *testing.T, devH DeviceHandler, token string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	devH.DeviceAuth(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("bearer was refused: %d %s", rec.Code, rec.Body.String())
	}
}

func insertDeviceRemoteDetails(t *testing.T, d Deps, deviceID, name, subdomain, tunnelID, tunnelToken string, localPort int) {
	t.Helper()
	if _, err := d.DB.Exec(`UPDATE devices SET name = ?, subdomain = ?, tunnel_id = ?, tunnel_token = ?,
  local_port = ?, last_seen_at = ? WHERE id = ?`,
		name, subdomain, tunnelID, tunnelToken, localPort, time.Now().Unix(), deviceID); err != nil {
		t.Fatal(err)
	}
}

func TestReopenPairingRequiresAccountPassword(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-password@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)

	if rec := reopenPairingRequest(t, acctH, devH, cookie, devID, ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing password %d %s", rec.Code, rec.Body.String())
	}
	var state string
	if err := d.DB.QueryRow(`SELECT state FROM devices WHERE id = ?`, devID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "bound" {
		t.Fatalf("missing password changed state to %q", state)
	}

	wrong := reopenPairingRequest(t, acctH, devH, cookie, devID, "not-the-password-1")
	if wrong.Code != http.StatusForbidden || wrong.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("wrong password %d cache-control=%q %s", wrong.Code, wrong.Header().Get("Cache-Control"), wrong.Body.String())
	}
	if !strings.Contains(wrong.Body.String(), "Pairing was not reopened") {
		t.Fatalf("wrong-password copy: %s", wrong.Body.String())
	}
	if err := d.DB.QueryRow(`SELECT state FROM devices WHERE id = ?`, devID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "bound" {
		t.Fatalf("wrong password changed state to %q", state)
	}
	assertDeviceBearerAccepted(t, devH, token)
	var failures int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`,
		signInAccountKey("customer", email)).Scan(&failures); err != nil || failures != 1 {
		t.Fatalf("wrong-password failures=%d err=%v", failures, err)
	}

	// The shared sign-in limit still throttles this route per network and email.
	for i := 0; i < authAttemptMax-1; i++ {
		if rec := reopenPairingRequest(t, acctH, devH, cookie, devID, "not-the-password-1"); rec.Code != http.StatusForbidden {
			t.Fatalf("throttled attempt %d: %d %s", i+2, rec.Code, rec.Body.String())
		}
	}
	if rec := reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("correct password past the network limit: %d %s", rec.Code, rec.Body.String())
	}
}

func TestReopenPairingKeepsLinkAndRemoteDetails(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-keep@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	accountID := accountIDForEmail(t, d, email)
	insertDeviceRemoteDetails(t, d, devID, "Kitchen Luna", "kitchen-luna", "tun_kitchen", "sealed_kitchen", 8123)

	now := time.Now().Unix()
	oldHash := security.HashToken(token)
	pairingID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))

	var state, owner, name, sub, tunnelID, tunnelToken, authHash, sealed, prevHash string
	var localPort, revoked int
	err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,''), COALESCE(name,''),
  COALESCE(subdomain,''), COALESCE(tunnel_id,''), COALESCE(tunnel_token,''), local_port, revoked,
  COALESCE(auth_token_hash,''), COALESCE(auth_token_sealed,''), COALESCE(previous_auth_token_hash,'')
 FROM devices WHERE id = ?`, devID).
		Scan(&state, &owner, &name, &sub, &tunnelID, &tunnelToken, &localPort, &revoked, &authHash, &sealed, &prevHash)
	if err != nil {
		t.Fatal(err)
	}
	if state != "pairing" || owner != accountID || revoked != 0 {
		t.Fatalf("device after reopen: state=%q owner=%q revoked=%d", state, owner, revoked)
	}
	if name != "Kitchen Luna" || sub != "kitchen-luna" || tunnelID != "tun_kitchen" ||
		tunnelToken != "sealed_kitchen" || localPort != 8123 {
		t.Fatalf("remote details lost: name=%q sub=%q tunnel=%q token=%q port=%d",
			name, sub, tunnelID, tunnelToken, localPort)
	}
	if authHash != oldHash || sealed != "" || prevHash != "" {
		t.Fatalf("credential not made unusable: hash=%q want old tombstone %q sealed=%q previous=%q",
			authHash, oldHash, sealed, prevHash)
	}

	var pairingAccount string
	var createdAt, expiresAt int64
	if err := d.DB.QueryRow(`SELECT account_id, created_at, expires_at FROM device_pairings WHERE device_id = ?`, devID).
		Scan(&pairingAccount, &createdAt, &expiresAt); err != nil {
		t.Fatal(err)
	}
	if pairingAccount != accountID {
		t.Fatalf("pairing account=%q, want %q", pairingAccount, accountID)
	}
	lifetime := int64(pairingLifetime / time.Second)
	if expiresAt-now < lifetime-60 || expiresAt-now > lifetime+60 {
		t.Fatalf("pairing expires in %ds, want about %ds", expiresAt-now, lifetime)
	}
	if createdAt < now-5 || createdAt > now+5 {
		t.Fatalf("pairing created_at=%d, now=%d", createdAt, now)
	}

	// The old bearer cannot authenticate: its hash is only a tombstone while the
	// state is 'pairing', so DeviceAuth answers the generic 401 rather than the
	// unbound/revoked 403 codes.
	assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusUnauthorized, "")
	if _, err := refreshDeviceToken(context.Background(), d.DB, token, time.Now().Unix()); !errors.Is(err, errInvalidDeviceCredential) {
		t.Fatalf("old bearer refresh error=%v", err)
	}
	var storedPairing string
	if err := d.DB.QueryRow(`SELECT id FROM device_pairings WHERE device_id = ?`, devID).Scan(&storedPairing); err != nil || storedPairing != pairingID {
		t.Fatalf("pairing row=%q err=%v, want %q", storedPairing, err, pairingID)
	}
}

// A first-time onboarding pairing must not be replaced by a reopen window: the
// Luna was never linked, and a lapsed reopen would otherwise leave it bound
// with no name, subdomain, or tunnel. The original window stays untouched.
func TestReopenPairingRefusesFreshOnboardingPairing(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-fresh@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")

	rec := startPairRequest(t, acctH, devH, cookie, uid)
	if rec.Code != http.StatusOK {
		t.Fatalf("start pair %d %s", rec.Code, rec.Body.String())
	}
	var started map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &started); err != nil {
		t.Fatal(err)
	}
	pairingID, _ := started["pairing_id"].(string)
	if pairingID == "" {
		t.Fatalf("missing pairing id: %v", started)
	}

	deviceBefore := readDeviceSnapshot(t, d, devID)
	if deviceBefore.state != "pairing" {
		t.Fatalf("fresh attempt state=%q, want pairing", deviceBefore.state)
	}
	pairingBefore := readPairingSnapshot(t, d, devID)
	if pairingBefore.id != pairingID {
		t.Fatalf("pairing id=%q, want %q", pairingBefore.id, pairingID)
	}
	if pairingBefore.reopen != 0 {
		t.Fatalf("fresh attempt reopen=%d, want 0", pairingBefore.reopen)
	}

	reopen := reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1")
	if reopen.Code != http.StatusConflict {
		t.Fatalf("fresh onboarding reopen %d %s", reopen.Code, reopen.Body.String())
	}
	if !strings.Contains(reopen.Body.String(), "This Luna is still pairing for the first time. Finish that pairing first.") {
		t.Fatalf("fresh onboarding copy: %s", reopen.Body.String())
	}

	deviceAfter := readDeviceSnapshot(t, d, devID)
	if deviceAfter != deviceBefore {
		t.Fatalf("refused reopen changed the device:\nbefore=%+v\nafter=%+v", deviceBefore, deviceAfter)
	}
	if deviceAfter.state != "pairing" {
		t.Fatalf("refused reopen changed state to %q", deviceAfter.state)
	}
	pairingAfter := readPairingSnapshot(t, d, devID)
	if pairingAfter.id != pairingID {
		t.Fatalf("pairing id=%q, want unchanged %q", pairingAfter.id, pairingID)
	}
	if pairingAfter != pairingBefore {
		t.Fatalf("refused reopen changed the pairing row:\nbefore=%+v\nafter=%+v", pairingBefore, pairingAfter)
	}
	if pairingAfter.reopen != 0 {
		t.Fatalf("reopen marker=%d, want 0", pairingAfter.reopen)
	}
}

// deviceSnapshot captures every field a pairing or reopen write could clear,
// so a refused attempt can be proven to have changed nothing.
type deviceSnapshot struct {
	state          string
	accountID      sql.NullString
	name           sql.NullString
	subdomain      sql.NullString
	tunnelID       sql.NullString
	tunnelToken    sql.NullString
	localPort      int
	revoked        int
	authHash       sql.NullString
	authSealed     sql.NullString
	prevHash       sql.NullString
	prevValidUntil sql.NullInt64
	lastSeenAt     sql.NullInt64
	lastPublicIP   sql.NullString
	lastPublicIPAt sql.NullInt64
}

func readDeviceSnapshot(t *testing.T, d Deps, deviceID string) deviceSnapshot {
	t.Helper()
	var s deviceSnapshot
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), account_id, name, subdomain, tunnel_id, tunnel_token,
  local_port, revoked, auth_token_hash, auth_token_sealed, previous_auth_token_hash,
  previous_auth_token_valid_until, last_seen_at, last_public_ip, last_public_ip_at
FROM devices WHERE id = ?`, deviceID).
		Scan(&s.state, &s.accountID, &s.name, &s.subdomain, &s.tunnelID, &s.tunnelToken,
			&s.localPort, &s.revoked, &s.authHash, &s.authSealed, &s.prevHash,
			&s.prevValidUntil, &s.lastSeenAt, &s.lastPublicIP, &s.lastPublicIPAt); err != nil {
		t.Fatal(err)
	}
	return s
}

type pairingSnapshot struct {
	id        string
	accountID string
	reopen    int
	createdAt int64
	expiresAt int64
}

func readPairingSnapshot(t *testing.T, d Deps, deviceID string) pairingSnapshot {
	t.Helper()
	var p pairingSnapshot
	if err := d.DB.QueryRow(`SELECT id, account_id, reopen, created_at, expires_at FROM device_pairings WHERE device_id = ?`, deviceID).
		Scan(&p.id, &p.accountID, &p.reopen, &p.createdAt, &p.expiresAt); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestReopenPairingRefreshesWindow(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-refresh@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	accountID := accountIDForEmail(t, d, email)
	insertDeviceRemoteDetails(t, d, devID, "Hallway Luna", "hallway-luna", "tun_hallway", "sealed_hallway", 8123)

	first := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	if _, err := d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE device_id = ?`,
		time.Now().Unix()+30, devID); err != nil {
		t.Fatal(err)
	}

	second := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	if second == first {
		t.Fatal("refresh reused the old pairing id")
	}
	now := time.Now().Unix()
	var count int
	var storedID string
	var expiresAt int64
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ?`, devID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("pairing rows=%d err=%v", count, err)
	}
	if err := d.DB.QueryRow(`SELECT id, expires_at FROM device_pairings WHERE device_id = ?`, devID).
		Scan(&storedID, &expiresAt); err != nil {
		t.Fatal(err)
	}
	lifetime := int64(pairingLifetime / time.Second)
	if storedID != second || expiresAt-now < lifetime-60 {
		t.Fatalf("window not refreshed: id=%q expires in %ds", storedID, expiresAt-now)
	}

	var state, owner, name, sub string
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,''), COALESCE(name,''), COALESCE(subdomain,'')
 FROM devices WHERE id = ?`, devID).Scan(&state, &owner, &name, &sub); err != nil {
		t.Fatal(err)
	}
	if state != "pairing" || owner != accountID || name != "Hallway Luna" || sub != "hallway-luna" {
		t.Fatalf("refresh changed the link: state=%q owner=%q name=%q sub=%q", state, owner, name, sub)
	}
	assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusUnauthorized, "")
}

func TestReopenPairingRefusesRevokedUnboundAndOtherAccounts(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const ownerEmail = "reopen-owner@b.co"
	const otherEmail = "reopen-other@b.co"
	owner := registerAccount(t, acctH, ownerEmail)
	other := registerAccount(t, acctH, otherEmail)
	verifyEmailFor(t, acctH, ownerEmail)
	verifyEmailFor(t, acctH, otherEmail)
	devID, uid := mintDevice(t, d, "official")
	_, token := pairDeviceForAccount(t, acctH, devH, owner, uid)
	accountID := accountIDForEmail(t, d, ownerEmail)

	if rec := reopenPairingRequest(t, acctH, devH, other, devID, "hunter22hunter1"); rec.Code != http.StatusNotFound {
		t.Fatalf("other account reopen %d %s", rec.Code, rec.Body.String())
	}
	var state, currentOwner string
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).
		Scan(&state, &currentOwner); err != nil {
		t.Fatal(err)
	}
	if state != "bound" || currentOwner != accountID {
		t.Fatalf("other account changed the device: state=%q owner=%q", state, currentOwner)
	}
	assertDeviceBearerAccepted(t, devH, token)

	if rec := accountRevokeRequest(acctH, devH, owner, devID); rec.Code != http.StatusOK {
		t.Fatalf("revoke %d %s", rec.Code, rec.Body.String())
	}
	revoked := reopenPairingRequest(t, acctH, devH, owner, devID, "hunter22hunter1")
	if revoked.Code != http.StatusConflict || !strings.Contains(revoked.Body.String(), "Reconnect") {
		t.Fatalf("revoked reopen %d %s", revoked.Code, revoked.Body.String())
	}
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).
		Scan(&state, &currentOwner); err != nil {
		t.Fatal(err)
	}
	if state != "revoked" || currentOwner != accountID {
		t.Fatalf("revoked reopen changed the device: state=%q owner=%q", state, currentOwner)
	}
	assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusForbidden, deviceRevokedCode)
	var pairings int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ?`, devID).Scan(&pairings); err != nil || pairings != 0 {
		t.Fatalf("revoked reopen left %d pairing rows (err=%v)", pairings, err)
	}

	if rec := accountUnbindRequest(acctH, devH, owner, devID, `{"password":"hunter22hunter1"}`); rec.Code != http.StatusOK {
		t.Fatalf("unbind %d %s", rec.Code, rec.Body.String())
	}
	if rec := reopenPairingRequest(t, acctH, devH, owner, devID, "hunter22hunter1"); rec.Code != http.StatusNotFound {
		t.Fatalf("unbound reopen %d %s", rec.Code, rec.Body.String())
	}
	var ownerAfter string
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).Scan(&state, &ownerAfter); err != nil {
		t.Fatal(err)
	}
	if state != "unbound" || ownerAfter != "" {
		t.Fatalf("unbound device changed: state=%q account=%q", state, ownerAfter)
	}
}

// wantRemote is what a test wrote into a device's name, address, tunnel, and
// port through insertDeviceRemoteDetails.
type wantRemote struct {
	name, subdomain, tunnelID, tunnelToken string
	localPort                              int
}

var atticRemote = wantRemote{"Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123}

func assertLinkedWithoutCredential(t *testing.T, d Deps, deviceID, accountID string, want wantRemote) {
	t.Helper()
	var state, owner, name, sub, tunnelID, tunnelToken, hash, sealed string
	var localPort int
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,''), COALESCE(name,''),
  COALESCE(subdomain,''), COALESCE(tunnel_id,''), COALESCE(tunnel_token,''), local_port,
  COALESCE(auth_token_hash,''), COALESCE(auth_token_sealed,'')
 FROM devices WHERE id = ?`, deviceID).
		Scan(&state, &owner, &name, &sub, &tunnelID, &tunnelToken, &localPort, &hash, &sealed); err != nil {
		t.Fatal(err)
	}
	if state != "bound" || owner != accountID || hash != "" || sealed != "" {
		t.Fatalf("closed window: state=%q owner=%q hash=%q sealed=%q", state, owner, hash, sealed)
	}
	if name != want.name || sub != want.subdomain || tunnelID != want.tunnelID ||
		tunnelToken != want.tunnelToken || localPort != want.localPort {
		t.Fatalf("closed window lost details: name=%q sub=%q tunnel=%q token=%q port=%d",
			name, sub, tunnelID, tunnelToken, localPort)
	}
}

// revealAccountDeviceTokenRequest posts the account password to the device's
// reveal-device-token route.
func revealAccountDeviceTokenRequest(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, deviceID, password string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/devices/"+deviceID+"/reveal-device-token", bytes.NewReader(body))
	req.AddCookie(cookie)
	req = withChiParam(req, "deviceID", deviceID)
	return withVerifiedAccount(acctH, devH.RevealDeviceToken, req)
}

// The account owner can show their own Luna's device token after re-entering
// their account password. The devices list never carries the full token, a
// wrong password shows nothing, and another account's Luna is not found.
func TestAccountRevealDeviceTokenAfterPasswordStepUp(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reveal-owner@b.co"
	const otherEmail = "reveal-other@b.co"
	cookie := registerAccount(t, acctH, email)
	other := registerAccount(t, acctH, otherEmail)
	verifyEmailFor(t, acctH, email)
	verifyEmailFor(t, acctH, otherEmail)
	devID, deviceToken := mintDevice(t, d, "official")
	pairDeviceForAccount(t, acctH, devH, cookie, deviceToken)

	// The list carries only a hint and whether a reveal is possible.
	listReq := httptest.NewRequest(http.MethodGet, "/account/devices", nil)
	listReq.AddCookie(cookie)
	list := withVerifiedAccount(acctH, acctH.Devices, listReq)
	if list.Code != http.StatusOK {
		t.Fatalf("devices %d %s", list.Code, list.Body.String())
	}
	if strings.Contains(list.Body.String(), deviceToken) || strings.Contains(list.Body.String(), "device_token_sealed") {
		t.Fatalf("devices list leaked the device token: %s", list.Body.String())
	}
	var listed struct {
		Devices []map[string]any `json:"devices"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil || len(listed.Devices) != 1 {
		t.Fatalf("devices list %v err=%v", listed, err)
	}
	if listed.Devices[0]["can_reveal_device_token"] != true {
		t.Fatalf("minted token should be revealable: %v", listed.Devices[0])
	}
	if listed.Devices[0]["device_token_hint"] != security.TokenHint(deviceToken) {
		t.Fatalf("hint %v want %v", listed.Devices[0]["device_token_hint"], security.TokenHint(deviceToken))
	}

	if rec := revealAccountDeviceTokenRequest(t, acctH, devH, cookie, devID, ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing password %d %s", rec.Code, rec.Body.String())
	}
	wrong := revealAccountDeviceTokenRequest(t, acctH, devH, cookie, devID, "not-the-password-1")
	if wrong.Code != http.StatusForbidden || wrong.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("wrong password %d cache-control=%q %s", wrong.Code, wrong.Header().Get("Cache-Control"), wrong.Body.String())
	}
	if !strings.Contains(wrong.Body.String(), "The device token was not shown") || strings.Contains(wrong.Body.String(), deviceToken) {
		t.Fatalf("wrong-password answer: %s", wrong.Body.String())
	}

	ok := revealAccountDeviceTokenRequest(t, acctH, devH, cookie, devID, "hunter22hunter1")
	if ok.Code != http.StatusOK || ok.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("reveal %d cache-control=%q %s", ok.Code, ok.Header().Get("Cache-Control"), ok.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(ok.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["device_token"] != security.GroupCrockford(deviceToken) {
		t.Fatalf("revealed token %v", body["device_token"])
	}

	if rec := revealAccountDeviceTokenRequest(t, acctH, devH, other, devID, "hunter22hunter1"); rec.Code != http.StatusNotFound {
		t.Fatalf("other account reveal %d %s", rec.Code, rec.Body.String())
	}
}

// A token saved before Connect kept a readable copy offers no reveal: the
// list says so, and the route points at the token on Luna itself.
func TestAccountRevealDeviceTokenLegacyRow(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reveal-legacy@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, deviceToken := mintDevice(t, d, "official")
	pairDeviceForAccount(t, acctH, devH, cookie, deviceToken)
	if _, err := d.DB.Exec(`UPDATE devices SET device_token_sealed = '' WHERE id = ?`, devID); err != nil {
		t.Fatal(err)
	}

	listReq := httptest.NewRequest(http.MethodGet, "/account/devices", nil)
	listReq.AddCookie(cookie)
	list := withVerifiedAccount(acctH, acctH.Devices, listReq)
	var listed struct {
		Devices []map[string]any `json:"devices"`
	}
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil || len(listed.Devices) != 1 {
		t.Fatalf("devices list %v err=%v", listed, err)
	}
	if listed.Devices[0]["can_reveal_device_token"] != false {
		t.Fatalf("legacy row must not offer a reveal: %v", listed.Devices[0])
	}

	rec := revealAccountDeviceTokenRequest(t, acctH, devH, cookie, devID, "hunter22hunter1")
	var errBody struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("legacy reveal body: %v", err)
	}
	if rec.Code != http.StatusConflict || !strings.Contains(errBody.Message, "Settings -> About -> Advanced -> Device token") {
		t.Fatalf("legacy reveal %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), deviceToken) {
		t.Fatalf("legacy reveal leaked the token: %s", rec.Body.String())
	}
}

// recoverPairingRequest posts the account password to the device's recover route.
func recoverPairingRequest(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, deviceID, password string) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/devices/"+deviceID+"/recover", bytes.NewReader(body))
	req.AddCookie(cookie)
	req = withChiParam(req, "deviceID", deviceID)
	return withVerifiedAccount(acctH, devH.Recover, req)
}

// A password check that cannot read the account is a server error, not a wrong
// guess: it must not charge the sign-in buckets.
func TestPasswordCheckReadErrorIsNotAWrongPassword(t *testing.T) {
	d := testDeps(t)
	// Hiding the table makes the read fail. Renaming also rewrites the child
	// tables' references, so the rest of the schema stays valid.
	if _, err := d.DB.Exec(`ALTER TABLE accounts RENAME TO accounts_hidden`); err != nil {
		t.Fatal(err)
	}
	const email = "check-read@b.co"
	req := httptest.NewRequest(http.MethodPost, "/devices/dev_x/recover", nil)
	status, message := verifyAccountPassword(d.DB, req, Account{ID: "acct_x", Email: email},
		"hunter22hunter1", "That password is wrong.")
	if status != http.StatusInternalServerError || message != passwordCheckErr {
		t.Fatalf("read error answered %d %q, want 500 %q", status, message, passwordCheckErr)
	}
	var failures int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM guess_attempts WHERE key = ?`,
		signInAccountKey("customer", email)).Scan(&failures); err != nil {
		t.Fatal(err)
	}
	if failures != 0 {
		t.Fatalf("read error charged %d attempts, want 0", failures)
	}
}

// Recovering a revoked Luna opens a fresh window that still has the account. If
// it lapses or is cancelled, the identity keeps its unlink date and name for
// Past Lunas.
func TestRecoveredWindowUnlinkStampsPastLunas(t *testing.T) {
	for _, ending := range []string{"lapse", "cancel"} {
		t.Run(ending, func(t *testing.T) {
			d := testDeps(t)
			acctH := AccountHandler{Deps: d}
			devH := DeviceHandler{Deps: d}
			const email = "recover-stamp@b.co"
			cookie := registerAccount(t, acctH, email)
			verifyEmailFor(t, acctH, email)
			devID, uid := mintDevice(t, d, "official")
			pairDeviceForAccount(t, acctH, devH, cookie, uid)
			accountID := accountIDForEmail(t, d, email)
			if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, name, purge_after, created_at)
VALUES (?, 'home-luna', ?, '', 'Living room drive', 0, ?)`, accountID, devID, time.Now().Unix()); err != nil {
				t.Fatal(err)
			}
			if rec := accountRevokeRequest(acctH, devH, cookie, devID); rec.Code != http.StatusOK {
				t.Fatalf("revoke %d %s", rec.Code, rec.Body.String())
			}
			rec := recoverPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1")
			pairingID := reopenPairingID(t, rec)
			if flag := pairingReopenFlag(t, d, pairingID); flag != 0 {
				t.Fatalf("recovery window reopened=%d, want a fresh attempt", flag)
			}

			switch ending {
			case "lapse":
				expirePairing(t, d, pairingID)
				if rec := pairingStatusRequest(t, acctH, devH, cookie, pairingID); rec.Code != http.StatusOK ||
					!strings.Contains(rec.Body.String(), `"status":"unbound"`) {
					t.Fatalf("lapsed recovery status %d %s", rec.Code, rec.Body.String())
				}
			case "cancel":
				req := httptest.NewRequest(http.MethodDelete, "/devices/pair/"+pairingID, nil)
				req.AddCookie(cookie)
				req = withChiParam(req, "pairingID", pairingID)
				if rec := withVerifiedAccount(acctH, devH.CancelPair, req); rec.Code != http.StatusOK {
					t.Fatalf("cancel %d %s", rec.Code, rec.Body.String())
				}
			}

			var unlinked int64
			var name string
			if err := d.DB.QueryRow(`SELECT unlinked_at, name FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`,
				accountID).Scan(&unlinked, &name); err != nil {
				t.Fatal(err)
			}
			if unlinked == 0 {
				t.Fatal("past Luna has no unlink date after its recovered window closed")
			}
			if name != "Living room drive" {
				t.Fatalf("past Luna name=%q, want its stored name", name)
			}
			var state, owner string
			if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).
				Scan(&state, &owner); err != nil {
				t.Fatal(err)
			}
			if state != "unbound" || owner != "" {
				t.Fatalf("device after the closed recovery: state=%q owner=%q", state, owner)
			}
		})
	}
}

// A reopen that is never claimed, or is cancelled, must not become an unbind.
func TestReopenWindowEndsWithoutUnlinking(t *testing.T) {
	for _, ending := range []string{"status", "claim", "cancel"} {
		t.Run(ending, func(t *testing.T) {
			d := testDeps(t)
			acctH := AccountHandler{Deps: d}
			devH := DeviceHandler{Deps: d}
			const email = "reopen-lapse@b.co"
			cookie := registerAccount(t, acctH, email)
			verifyEmailFor(t, acctH, email)
			devID, uid := mintDevice(t, d, "official")
			_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
			accountID := accountIDForEmail(t, d, email)
			insertDeviceRemoteDetails(t, d, devID, "Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123)
			pairingID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))

			switch ending {
			case "status":
				if _, err := d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE id = ?`,
					time.Now().Unix()-1, pairingID); err != nil {
					t.Fatal(err)
				}
				rec := pairingStatusRequest(t, acctH, devH, cookie, pairingID)
				if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"expired"`) {
					t.Fatalf("lapsed status %d %s", rec.Code, rec.Body.String())
				}
			case "claim":
				if _, err := d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE id = ?`,
					time.Now().Unix()-1, pairingID); err != nil {
					t.Fatal(err)
				}
				if rec := claimPairRequest(devH, uid); rec.Code != http.StatusNotFound {
					t.Fatalf("lapsed claim %d %s", rec.Code, rec.Body.String())
				}
			case "cancel":
				req := httptest.NewRequest(http.MethodDelete, "/devices/pair/"+pairingID, nil)
				req.AddCookie(cookie)
				req = withChiParam(req, "pairingID", pairingID)
				if rec := withVerifiedAccount(acctH, devH.CancelPair, req); rec.Code != http.StatusOK {
					t.Fatalf("cancel %d %s", rec.Code, rec.Body.String())
				}
			}

			assertLinkedWithoutCredential(t, d, devID, accountID, atticRemote)
			// The old credential never comes back.
			assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusUnauthorized, "")
			// The person can simply open another window.
			reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
		})
	}
}

func expirePairing(t *testing.T, d Deps, pairingID string) {
	t.Helper()
	if _, err := d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE id = ?`,
		time.Now().Unix()-1, pairingID); err != nil {
		t.Fatal(err)
	}
}

func pairingReopenFlag(t *testing.T, d Deps, pairingID string) int {
	t.Helper()
	var reopen int
	if err := d.DB.QueryRow(`SELECT reopen FROM device_pairings WHERE id = ?`, pairingID).Scan(&reopen); err != nil {
		t.Fatal(err)
	}
	return reopen
}

// The reopen intent lives on the pairing row, not on the credential hash the
// first close clears, so a second reopen must still keep the link when it lapses
// or is cancelled.
func TestSecondReopenWindowEndsWithoutUnlinking(t *testing.T) {
	for _, ending := range []string{"lapse", "cancel"} {
		t.Run(ending, func(t *testing.T) {
			d := testDeps(t)
			acctH := AccountHandler{Deps: d}
			devH := DeviceHandler{Deps: d}
			const email = "reopen-twice@b.co"
			cookie := registerAccount(t, acctH, email)
			verifyEmailFor(t, acctH, email)
			devID, uid := mintDevice(t, d, "official")
			_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
			accountID := accountIDForEmail(t, d, email)
			insertDeviceRemoteDetails(t, d, devID, "Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123)

			first := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
			if got := pairingReopenFlag(t, d, first); got != 1 {
				t.Fatalf("first reopen marker=%d", got)
			}
			expirePairing(t, d, first)
			if rec := pairingStatusRequest(t, acctH, devH, cookie, first); rec.Code != http.StatusOK ||
				!strings.Contains(rec.Body.String(), `"status":"expired"`) {
				t.Fatalf("first lapse %d %s", rec.Code, rec.Body.String())
			}
			assertLinkedWithoutCredential(t, d, devID, accountID, atticRemote)

			second := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
			if got := pairingReopenFlag(t, d, second); got != 1 {
				t.Fatalf("second reopen marker=%d", got)
			}
			switch ending {
			case "lapse":
				expirePairing(t, d, second)
				if rec := pairingStatusRequest(t, acctH, devH, cookie, second); rec.Code != http.StatusOK ||
					!strings.Contains(rec.Body.String(), `"status":"expired"`) {
					t.Fatalf("second lapse %d %s", rec.Code, rec.Body.String())
				}
			case "cancel":
				req := httptest.NewRequest(http.MethodDelete, "/devices/pair/"+second, nil)
				req.AddCookie(cookie)
				req = withChiParam(req, "pairingID", second)
				if rec := withVerifiedAccount(acctH, devH.CancelPair, req); rec.Code != http.StatusOK {
					t.Fatalf("cancel second reopen %d %s", rec.Code, rec.Body.String())
				}
			}

			assertLinkedWithoutCredential(t, d, devID, accountID, atticRemote)
			assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusUnauthorized, "")
			// A third window is still possible, and still keeps the link.
			third := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
			if got := pairingReopenFlag(t, d, third); got != 1 {
				t.Fatalf("third reopen marker=%d", got)
			}
		})
	}
}

// A reopen without a device token would open a window no Luna can claim.
func TestReopenPairingRefusesWithoutDeviceToken(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-no-token@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	_, token := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	insertDeviceRemoteDetails(t, d, devID, "Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123)
	if _, err := d.DB.Exec(`UPDATE devices SET device_token_hash = '' WHERE id = ?`, devID); err != nil {
		t.Fatal(err)
	}

	rec := reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1")
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), "device token") {
		t.Fatalf("reopen without device token %d %s", rec.Code, rec.Body.String())
	}
	var state, name, sub string
	if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(name,''), COALESCE(subdomain,'')
FROM devices WHERE id = ?`, devID).Scan(&state, &name, &sub); err != nil {
		t.Fatal(err)
	}
	if state != "bound" || name != "Attic Luna" || sub != "attic-luna" {
		t.Fatalf("refused reopen changed the device: state=%q name=%q sub=%q", state, name, sub)
	}
	assertDeviceBearerAccepted(t, devH, token)
	// The onboarding attempt row is kept after a claim so the account's poll
	// keeps answering "bound"; a refused reopen must not add to it or turn it
	// into a reopen window.
	var reopenRows int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ? AND COALESCE(reopen,0) = 1`, devID).
		Scan(&reopenRows); err != nil || reopenRows != 0 {
		t.Fatalf("refused reopen opened %d reopen windows (err=%v)", reopenRows, err)
	}
	var pairings int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ?`, devID).Scan(&pairings); err != nil || pairings != 1 {
		t.Fatalf("refused reopen changed the pairing rows: %d (err=%v)", pairings, err)
	}
}

// A lapsed reopen keeps its row so the account page can be told "expired" on
// every poll instead of losing the attempt with a 404.
func TestReopenPairStatusKeepsReportingExpired(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	const email = "reopen-repeat@b.co"
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	devID, uid := mintDevice(t, d, "official")
	pairDeviceForAccount(t, acctH, devH, cookie, uid)
	accountID := accountIDForEmail(t, d, email)
	insertDeviceRemoteDetails(t, d, devID, "Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123)
	pairingID := reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
	expirePairing(t, d, pairingID)

	for i := 0; i < 3; i++ {
		rec := pairingStatusRequest(t, acctH, devH, cookie, pairingID)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"expired"`) {
			t.Fatalf("poll %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	var count int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE id = ?`, pairingID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expired reopen row=%d err=%v", count, err)
	}
	assertLinkedWithoutCredential(t, d, devID, accountID, atticRemote)
}

// Cancelling from Luna's side is the same intent test as the account route: a
// reopen keeps the link, a fresh attempt clears it.
func TestCancelPairClaimRespectsTheWindowIntent(t *testing.T) {
	for _, mode := range []string{"reopen", "fresh"} {
		t.Run(mode, func(t *testing.T) {
			d := testDeps(t)
			acctH := AccountHandler{Deps: d}
			devH := DeviceHandler{Deps: d}
			const email = "cancel-claim@b.co"
			cookie := registerAccount(t, acctH, email)
			verifyEmailFor(t, acctH, email)
			devID, uid := mintDevice(t, d, "official")
			accountID := ""
			if mode == "reopen" {
				pairDeviceForAccount(t, acctH, devH, cookie, uid)
				accountID = accountIDForEmail(t, d, email)
				insertDeviceRemoteDetails(t, d, devID, "Attic Luna", "attic-luna", "tun_attic", "sealed_attic", 8123)
				reopenPairingID(t, reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"))
			} else if rec := startPairRequest(t, acctH, devH, cookie, uid); rec.Code != http.StatusOK {
				t.Fatalf("start pair %d %s", rec.Code, rec.Body.String())
			}
			body, _ := json.Marshal(pairingInput{DeviceToken: uid})
			rec := httptest.NewRecorder()
			devH.CancelPairClaim(rec, httptest.NewRequest(http.MethodPost, "/devices/pair/cancel", bytes.NewReader(body)))
			if rec.Code != http.StatusNoContent {
				t.Fatalf("cancel claim %d %s", rec.Code, rec.Body.String())
			}

			var state, owner string
			if err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).
				Scan(&state, &owner); err != nil {
				t.Fatal(err)
			}
			if mode == "reopen" {
				if state != "bound" || owner != accountID {
					t.Fatalf("cancelled reopen: state=%q owner=%q", state, owner)
				}
				assertLinkedWithoutCredential(t, d, devID, accountID, atticRemote)
			} else if state != "unbound" || owner != "" {
				t.Fatalf("cancelled fresh attempt: state=%q owner=%q", state, owner)
			}
		})
	}
}
