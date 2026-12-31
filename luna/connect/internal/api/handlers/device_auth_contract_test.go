package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

func statusWithToken(devH DeviceHandler, token string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/status", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	devH.DeviceAuth(http.HandlerFunc(devH.Status)).ServeHTTP(rec, req)
	return rec
}

func assertDeviceCredentialError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("credential status=%d, want %d: %s", rec.Code, status, rec.Body.String())
	}
	var out struct {
		Error   string `json:"error"`
		Message string `json:"message"`
		Code    string `json:"code"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Error == "" || out.Error != out.Message {
		t.Fatalf("credential error is not generic: %s", rec.Body.String())
	}
	if out.Code != code {
		t.Fatalf("credential code=%q, want %q: %s", out.Code, code, rec.Body.String())
	}
	message := strings.ToLower(out.Error)
	if strings.Contains(message, "unbound") || strings.Contains(message, "revoked") {
		t.Fatalf("credential message exposed device state: %q", out.Error)
	}
}

func TestDeviceAuthInvalidAndUnknownTokensReturnUnauthorized(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	for _, token := range []string{"", "not-a-token", security.AuthToken()} {
		assertDeviceCredentialError(t, statusWithToken(devH, token), http.StatusUnauthorized, "")
	}
}

func TestRollingTokenRotationAndLostResponseOverlap(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "rotate@b.co")
	verifyEmailFor(t, acctH, "rotate@b.co")
	_, uid := mintDevice(t, d, "official")
	_, first := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	now := time.Now().Unix()

	second, err := refreshDeviceToken(context.Background(), d.DB, first, now)
	if err != nil || second == first || !security.ValidAuthToken(second) {
		t.Fatalf("first rotation second=%q err=%v", second, err)
	}
	if rec := statusWithToken(devH, first); rec.Code != http.StatusUnauthorized {
		t.Fatalf("previous token worked on status: %d", rec.Code)
	}
	if rec := statusWithToken(devH, second); rec.Code != http.StatusOK {
		t.Fatalf("rotated token failed status: %d %s", rec.Code, rec.Body.String())
	}
	if rec := statusWithToken(devH, second); rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("status cache control=%q", rec.Header().Get("Cache-Control"))
	}
	retry, err := refreshDeviceToken(context.Background(), d.DB, first, now+30)
	if err != nil || retry != second {
		t.Fatalf("lost-response retry did not return current token: retry=%q want=%q err=%v", retry, second, err)
	}

	third, err := refreshDeviceToken(context.Background(), d.DB, second, now+40)
	if err != nil || third == second {
		t.Fatalf("second rotation third=%q err=%v", third, err)
	}
	if _, err := refreshDeviceToken(context.Background(), d.DB, first, now+50); err == nil {
		t.Fatal("two-generation-old token remained in overlap")
	}
	if rec := statusWithToken(devH, second); rec.Code != http.StatusUnauthorized {
		t.Fatalf("rotated-out token worked on status: %d", rec.Code)
	}
	if rec := statusWithToken(devH, third); rec.Code != http.StatusOK {
		t.Fatalf("latest token failed status: %d", rec.Code)
	}
	_, _ = d.DB.Exec(`UPDATE devices SET previous_auth_token_valid_until = ? WHERE device_token_hash = ?`, now-1, security.HashToken(uid))
	if _, err := refreshDeviceToken(context.Background(), d.DB, second, now); err == nil {
		t.Fatal("expired overlap token was accepted")
	}
}

func TestUnbindAndRevokeInvalidateImmediatelyAndRecoveryRequiresStepUp(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "recover@b.co")
	verifyEmailFor(t, acctH, "recover@b.co")
	devID, uid := mintDevice(t, d, "official")
	_, first := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	rotated, err := refreshDeviceToken(context.Background(), d.DB, first, time.Now().Unix())
	if err != nil || rotated == first {
		t.Fatalf("rotation before unbind token=%q err=%v", rotated, err)
	}
	assertDeviceCredentialError(t, statusWithToken(devH, first), http.StatusUnauthorized, "")

	unbind := httptest.NewRequest(http.MethodDelete, "/devices/"+devID, nil)
	unbind.AddCookie(cookie)
	unbind = withChiParam(unbind, "deviceID", devID)
	if rec := withVerifiedAccount(acctH, devH.Unbind, unbind); rec.Code != http.StatusOK {
		t.Fatalf("unbind %d %s", rec.Code, rec.Body.String())
	}
	assertDeviceCredentialError(t, statusWithToken(devH, first), http.StatusForbidden, deviceUnboundCode)
	assertDeviceCredentialError(t, statusWithToken(devH, rotated), http.StatusForbidden, deviceUnboundCode)
	if _, err := refreshDeviceToken(context.Background(), d.DB, first, time.Now().Unix()); !errors.Is(err, errDeviceUnbound) {
		t.Fatalf("unbound previous token refresh error=%v", err)
	}
	if _, err := refreshDeviceToken(context.Background(), d.DB, rotated, time.Now().Unix()); !errors.Is(err, errDeviceUnbound) {
		t.Fatalf("unbound current token refresh error=%v", err)
	}

	_, second := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	revokeReq := httptest.NewRequest(http.MethodPost, "/devices/"+devID+"/revoke", nil)
	revokeReq.AddCookie(cookie)
	revokeReq = withChiParam(revokeReq, "deviceID", devID)
	if rec := withVerifiedAccount(acctH, devH.Revoke, revokeReq); rec.Code != http.StatusOK {
		t.Fatalf("revoke %d %s", rec.Code, rec.Body.String())
	}
	assertDeviceCredentialError(t, statusWithToken(devH, second), http.StatusForbidden, deviceRevokedCode)
	if _, err := refreshDeviceToken(context.Background(), d.DB, second, time.Now().Unix()); !errors.Is(err, errDeviceRevoked) {
		t.Fatalf("revoked token refresh error=%v", err)
	}

	recoverReq := httptest.NewRequest(http.MethodPost, "/devices/"+devID+"/recover", bytes.NewReader([]byte(`{}`)))
	recoverReq.AddCookie(cookie)
	recoverReq = withChiParam(recoverReq, "deviceID", devID)
	rec := withVerifiedAccount(acctH, devH.Recover, recoverReq)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), stepUpRequiredMessage) {
		t.Fatalf("recover without step-up %d %s", rec.Code, rec.Body.String())
	}
	var state string
	_ = d.DB.QueryRow(`SELECT state FROM devices WHERE id = ?`, devID).Scan(&state)
	if state != "revoked" {
		t.Fatalf("missing step-up changed state to %s", state)
	}
	markSteppedUp(t, acctH, cookie)
	recoverReq = httptest.NewRequest(http.MethodPost, "/devices/"+devID+"/recover", bytes.NewReader([]byte(`{}`)))
	recoverReq.AddCookie(cookie)
	recoverReq = withChiParam(recoverReq, "deviceID", devID)
	recovered := withVerifiedAccount(acctH, devH.Recover, recoverReq)
	if recovered.Code != http.StatusOK {
		t.Fatalf("recover %d %s", recovered.Code, recovered.Body.String())
	}
	var out map[string]any
	_ = json.Unmarshal(recovered.Body.Bytes(), &out)
	pairingID, _ := out["pairing_id"].(string)
	if status := pairingStatusRequest(t, acctH, devH, cookie, pairingID); status.Code != http.StatusOK || !strings.Contains(status.Body.String(), `"status":"waiting"`) {
		t.Fatalf("recovery pairing status %d %s", status.Code, status.Body.String())
	}
	claim := claimPairRequest(devH, uid)
	if claim.Code != http.StatusOK {
		t.Fatalf("recovery claim %d %s", claim.Code, claim.Body.String())
	}
}

func TestLegacyPermanentTokenRejectedOnEveryDeviceRoute(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "legacy@b.co")
	verifyEmailFor(t, acctH, "legacy@b.co")
	_, uid := mintDevice(t, d, "official")
	_, current := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	// The device token is never accepted as a bearer credential.
	legacy := uid

	status := httptest.NewRequest(http.MethodGet, "/status", nil)
	status.Header.Set("Authorization", "Bearer "+legacy)
	domain := httptest.NewRequest(http.MethodPost, "/domain", strings.NewReader(`{"subdomain":"legacy-box"}`))
	domain.Header.Set("Authorization", "Bearer "+legacy)
	unregister := httptest.NewRequest(http.MethodPost, "/unregister", nil)
	unregister.Header.Set("Authorization", "Bearer "+legacy)
	for _, req := range []*http.Request{status, domain, unregister} {
		rec := httptest.NewRecorder()
		devH.DeviceAuth(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})).ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("legacy token reached %s: %d", req.URL.Path, rec.Code)
		}
	}

	storage := storageRouter(d)
	usage := httptest.NewRequest(http.MethodGet, "/storage/usage", nil)
	usage.Header.Set("Authorization", "Bearer "+legacy)
	usage.Header.Set("X-Luna-Id", "legacy-luna")
	usageRec := httptest.NewRecorder()
	storage.ServeHTTP(usageRec, usage)
	if usageRec.Code != http.StatusUnauthorized {
		t.Fatalf("legacy storage token %d %s", usageRec.Code, usageRec.Body.String())
	}
	signing := httptest.NewRequest(http.MethodPost, "/storage/luna-ids/legacy-luna/signing-public", strings.NewReader(strings.Repeat("a", 128)))
	signing.Header.Set("Authorization", "Bearer "+legacy)
	signing = withChiParam(signing, "id", "legacy-luna")
	signingRec := httptest.NewRecorder()
	storage.ServeHTTP(signingRec, signing)
	if signingRec.Code != http.StatusUnauthorized {
		t.Fatalf("legacy signing token %d %s", signingRec.Code, signingRec.Body.String())
	}
	if rec := statusWithToken(devH, current); rec.Code != http.StatusOK {
		t.Fatalf("current token regressed: %d", rec.Code)
	}
}

func TestProvisioningOutputsOneDeviceTokenAndStoresHashAndSealedCopy(t *testing.T) {
	d := testDeps(t)
	onb := OnboardingHandler{Deps: d}
	single := httptest.NewRecorder()
	onb.AdminMint(single, httptest.NewRequest(http.MethodPost, "/admin/device-tokens", strings.NewReader(`{}`)))
	if single.Code != http.StatusCreated {
		t.Fatalf("single mint %d %s", single.Code, single.Body.String())
	}
	if single.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("single mint cache control=%q", single.Header().Get("Cache-Control"))
	}
	var one map[string]any
	_ = json.Unmarshal(single.Body.Bytes(), &one)
	token, _ := one["device_token"].(string)
	if !security.IsDeviceTokenShape(security.NormalizeDeviceToken(token)) || token != security.GroupCrockford(token) {
		t.Fatalf("single provisioning output: %v", one)
	}
	for _, gone := range []string{"device_uid", "verification_code", "code"} {
		if _, has := one[gone]; has {
			t.Fatalf("single mint still returns %q: %v", gone, one)
		}
	}
	var storedHash, storedSealed, storedHint string
	if err := d.DB.QueryRow(`SELECT device_token_hash, COALESCE(device_token_sealed,''), device_token_hint FROM devices WHERE id = ?`, one["id"]).Scan(&storedHash, &storedSealed, &storedHint); err != nil {
		t.Fatal(err)
	}
	if storedHash != security.HashToken(security.NormalizeDeviceToken(token)) || storedHint != security.TokenHint(token) {
		t.Fatalf("stored hash/hint do not match the minted token: %q %q", storedHash, storedHint)
	}
	if strings.Contains(storedHash, security.NormalizeDeviceToken(token)) {
		t.Fatal("device token stored in the clear")
	}
	if !strings.HasPrefix(storedSealed, security.SealedPrefix) {
		t.Fatalf("sealed copy is not encrypted: %q", storedSealed)
	}
	opened, err := security.OpenString(storedSealed)
	if err != nil || opened != security.NormalizeDeviceToken(token) {
		t.Fatalf("sealed copy does not open to the minted token: %q err=%v", opened, err)
	}

	bulk := httptest.NewRecorder()
	onb.AdminMintBulk(bulk, httptest.NewRequest(http.MethodPost, "/admin/device-tokens/bulk", strings.NewReader(`{"count":2}`)))
	if bulk.Code != http.StatusCreated {
		t.Fatalf("bulk mint %d %s", bulk.Code, bulk.Body.String())
	}
	if bulk.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("bulk mint cache control=%q", bulk.Header().Get("Cache-Control"))
	}
	var many map[string]any
	_ = json.Unmarshal(bulk.Body.Bytes(), &many)
	lines := many["tokens"].([]any)
	if len(lines) != 2 {
		t.Fatalf("bulk lines: %v", lines)
	}
	for _, raw := range lines {
		line := raw.(string)
		if line != security.NormalizeDeviceToken(line) || !security.IsDeviceTokenShape(line) {
			t.Fatalf("factory TOKENS line %q must be one ungrouped token", raw)
		}
	}
}
