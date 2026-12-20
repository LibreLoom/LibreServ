package handlers

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

func startPairRequest(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, deviceToken string) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(pairingInput{DeviceToken: deviceToken})
	req := httptest.NewRequest(http.MethodPost, "/devices/pair", bytes.NewReader(body))
	req.AddCookie(cookie)
	return withVerifiedAccount(acctH, devH.StartPair, req)
}

func claimPairRequest(devH DeviceHandler, deviceToken string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(pairingInput{DeviceToken: deviceToken})
	rec := httptest.NewRecorder()
	devH.ClaimPair(rec, httptest.NewRequest(http.MethodPost, "/devices/pair/claim", bytes.NewReader(body)))
	return rec
}

func pairingStatusRequest(t *testing.T, acctH AccountHandler, devH DeviceHandler, cookie *http.Cookie, pairingID string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/devices/pair/"+pairingID, nil)
	req.AddCookie(cookie)
	req = withChiParam(req, "pairingID", pairingID)
	return withVerifiedAccount(acctH, devH.PairStatus, req)
}

func TestPairingStateTransitionsExpiryCancellationAndFirstClaim(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie1 := registerAccount(t, acctH, "pair-one@b.co")
	cookie2 := registerAccount(t, acctH, "pair-two@b.co")
	verifyEmailFor(t, acctH, "pair-one@b.co")
	verifyEmailFor(t, acctH, "pair-two@b.co")
	devID, uid := mintDevice(t, d, "official")

	start1 := startPairRequest(t, acctH, devH, cookie1, uid)
	if start1.Code != http.StatusOK {
		t.Fatalf("start one %d %s", start1.Code, start1.Body.String())
	}
	var started map[string]any
	_ = json.Unmarshal(start1.Body.Bytes(), &started)
	pairingID := started["pairing_id"].(string)
	if again := startPairRequest(t, acctH, devH, cookie1, uid); again.Code != http.StatusOK || !strings.Contains(again.Body.String(), pairingID) {
		t.Fatalf("same-account retry must retain live attempt: %d %s", again.Code, again.Body.String())
	}
	if other := startPairRequest(t, acctH, devH, cookie2, uid); other.Code != http.StatusBadRequest {
		t.Fatalf("live attempt displaced for another account: %d %s", other.Code, other.Body.String())
	}
	if status := pairingStatusRequest(t, acctH, devH, cookie1, pairingID); status.Code != http.StatusOK || !strings.Contains(status.Body.String(), `"status":"waiting"`) {
		t.Fatalf("waiting status %d %s", status.Code, status.Body.String())
	}

	_, _ = d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE id = ?`, time.Now().Unix()-1, pairingID)
	if status := pairingStatusRequest(t, acctH, devH, cookie1, pairingID); status.Code != http.StatusOK || !strings.Contains(status.Body.String(), `"status":"unbound"`) {
		t.Fatalf("expired status %d %s", status.Code, status.Body.String())
	}
	var state string
	var account sql.NullString
	_ = d.DB.QueryRow(`SELECT state, account_id FROM devices WHERE id = ?`, devID).Scan(&state, &account)
	if state != "unbound" || account.Valid {
		t.Fatalf("expired attempt did not return to unbound: state=%s account=%v", state, account)
	}

	start2 := startPairRequest(t, acctH, devH, cookie2, uid)
	if start2.Code != http.StatusOK {
		t.Fatalf("replacement start %d %s", start2.Code, start2.Body.String())
	}
	_ = json.Unmarshal(start2.Body.Bytes(), &started)
	pairingID = started["pairing_id"].(string)
	cancelReq := httptest.NewRequest(http.MethodDelete, "/devices/pair/"+pairingID, nil)
	cancelReq.AddCookie(cookie2)
	cancelReq = withChiParam(cancelReq, "pairingID", pairingID)
	cancelRec := withVerifiedAccount(acctH, devH.CancelPair, cancelReq)
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("cancel %d %s", cancelRec.Code, cancelRec.Body.String())
	}
	if rec := claimPairRequest(devH, uid); rec.Code != http.StatusNotFound {
		t.Fatalf("cancelled attempt claimed: %d %s", rec.Code, rec.Body.String())
	}

	start3 := startPairRequest(t, acctH, devH, cookie1, uid)
	if start3.Code != http.StatusOK {
		t.Fatalf("final start %d %s", start3.Code, start3.Body.String())
	}
	_ = json.Unmarshal(start3.Body.Bytes(), &started)
	pairingID = started["pairing_id"].(string)
	claim := claimPairRequest(devH, uid)
	if claim.Code != http.StatusOK {
		t.Fatalf("first claim %d %s", claim.Code, claim.Body.String())
	}
	if replay := claimPairRequest(devH, uid); replay.Code != http.StatusNotFound {
		t.Fatalf("second claim %d %s", replay.Code, replay.Body.String())
	}
	if status := pairingStatusRequest(t, acctH, devH, cookie1, pairingID); status.Code != http.StatusOK || !strings.Contains(status.Body.String(), `"status":"bound"`) || !strings.Contains(status.Body.String(), devID) {
		t.Fatalf("claimed pairing status: %d %s", status.Code, status.Body.String())
	}
}

func TestPairingErrorsAreGeneric(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "generic@b.co")
	verifyEmailFor(t, acctH, "generic@b.co")
	_, uid := mintDevice(t, d, "official")

	unknown := startPairRequest(t, acctH, devH, cookie, security.DeviceToken())
	malformed := startPairRequest(t, acctH, devH, cookie, "A3F91C")
	if unknown.Code != http.StatusBadRequest || malformed.Code != unknown.Code || unknown.Body.String() != malformed.Body.String() {
		t.Fatalf("pairing errors differ: unknown=%d %s malformed=%d %s", unknown.Code, unknown.Body.String(), malformed.Code, malformed.Body.String())
	}
	if strings.Contains(unknown.Body.String(), "not found") || strings.Contains(unknown.Body.String(), uid) {
		t.Fatalf("generic error leaked device existence: %s", unknown.Body.String())
	}
}

func TestClaimPairRepeatedNoAttemptPollingDoesNotCountAsFailure(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	_, uid := mintDevice(t, d, "official")

	for i := 0; i < pairingIPFailures*2+1; i++ {
		rec := claimPairRequest(devH, uid)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("no-attempt poll %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	ip := ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))
	var failures int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM guess_attempts WHERE key = ?`, "pair-ip:"+ip).Scan(&failures); err != nil {
		t.Fatal(err)
	}
	if failures != 0 {
		t.Fatalf("ordinary no-attempt polling recorded %d failures", failures)
	}

	cookie := registerAccount(t, acctH, "no-attempt@b.co")
	verifyEmailFor(t, acctH, "no-attempt@b.co")
	_, _ = pairDeviceForAccount(t, acctH, devH, cookie, uid)
}

func TestRepeatedClaimPollsForOneUnknownTokenDoNotExhaustSharedIPBudget(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	stale := security.DeviceToken()

	for i := 0; i < pairingIPFailures; i++ {
		rec := claimPairRequest(devH, stale)
		want := http.StatusNotFound
		if i >= pairingDeviceFailures {
			want = http.StatusTooManyRequests
		}
		if rec.Code != want {
			t.Fatalf("stale poll %d: got %d %s, want %d", i+1, rec.Code, rec.Body.String(), want)
		}
	}
	ip := ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))
	var deviceFailures, ipFailures int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`,
		"pair-device:"+security.HashToken(stale)).Scan(&deviceFailures); err != nil || deviceFailures != pairingDeviceFailures {
		t.Fatalf("device bucket count=%d err=%v, want %d", deviceFailures, err, pairingDeviceFailures)
	}
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+ip).Scan(&ipFailures); err != nil || ipFailures != pairingDeviceFailures {
		t.Fatalf("IP bucket count=%d err=%v, want %d", ipFailures, err, pairingDeviceFailures)
	}

	// Pairing from the same household IP must still work while a stale Luna
	// keeps polling with an unknown token.
	cookie := registerAccount(t, acctH, "stale-poller@b.co")
	verifyEmailFor(t, acctH, "stale-poller@b.co")
	_, uid := mintDevice(t, d, "official")
	if rec := startPairRequest(t, acctH, devH, cookie, uid); rec.Code != http.StatusOK {
		t.Fatalf("start pairing after stale polls: %d %s", rec.Code, rec.Body.String())
	}
}

func TestClaimPairInvalidTokenIsGenericAndThrottled(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	_, uid := mintDevice(t, d, "official")

	noAttempt := claimPairRequest(devH, uid)
	if noAttempt.Code != http.StatusNotFound {
		t.Fatalf("no-attempt response %d %s", noAttempt.Code, noAttempt.Body.String())
	}
	for i := 0; i < pairingIPFailures; i++ {
		rec := claimPairRequest(devH, security.DeviceToken())
		if rec.Code != http.StatusNotFound || rec.Body.String() != noAttempt.Body.String() {
			t.Fatalf("invalid-token response %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if rec := claimPairRequest(devH, security.DeviceToken()); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("invalid token was not throttled: %d %s", rec.Code, rec.Body.String())
	}
	ip := ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))
	var failures int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+ip).Scan(&failures); err != nil {
		t.Fatal(err)
	}
	if failures != pairingIPFailures {
		t.Fatalf("invalid-token failures=%d, want %d", failures, pairingIPFailures)
	}
}

func TestPairingLimitsUseTrustedClientIPAndSurviveRestart(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	const forwarded = "203.0.113.77"
	const peer = "198.51.100.10"

	claimWrong := func(remote, cf string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(pairingInput{DeviceToken: security.DeviceToken()})
		req := httptest.NewRequest(http.MethodPost, "/devices/pair/claim", bytes.NewReader(body))
		req.RemoteAddr = remote
		if cf != "" {
			req.Header.Set("CF-Connecting-IP", cf)
		}
		rec := httptest.NewRecorder()
		devH.ClaimPair(rec, req)
		return rec
	}
	// A forwarding header from an untrusted peer never names the client.
	if rec := claimWrong(peer+":1234", forwarded); rec.Code != http.StatusNotFound {
		t.Fatalf("untrusted header request: %d %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+peer).Scan(&count); err != nil || count != 1 {
		t.Fatalf("peer bucket count=%d err=%v", count, err)
	}
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+forwarded).Scan(&count); err == nil {
		t.Fatalf("client-supplied header was trusted: count=%d", count)
	}
	// A trusted proxy (loopback) speaks for the forwarded client.
	for i := 0; i < pairingIPFailures; i++ {
		if rec := claimWrong("127.0.0.1:1234", forwarded); rec.Code != http.StatusNotFound {
			t.Fatalf("trusted-proxy failure %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if rec := claimWrong("127.0.0.1:1234", forwarded); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("over IP limit: %d %s", rec.Code, rec.Body.String())
	}
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+forwarded).Scan(&count); err != nil || count != pairingIPFailures {
		t.Fatalf("persisted IP failures=%d err=%v", count, err)
	}
	var sequence int
	var databaseName, path string
	if err := d.DB.QueryRow(`PRAGMA database_list`).Scan(&sequence, &databaseName, &path); err != nil {
		t.Fatal(err)
	}
	_ = d.DB.Close()
	reopened, err := database.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if err := database.Migrate(reopened); err != nil {
		t.Fatal(err)
	}
	if err := reopened.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+forwarded).Scan(&count); err != nil || count != pairingIPFailures {
		t.Fatalf("IP failures did not survive reopen: count=%d err=%v", count, err)
	}
}

func TestPairingAccountAndIPLimits(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "limits@b.co")
	verifyEmailFor(t, acctH, "limits@b.co")
	ipKey := "pair-ip:" + ClientIP(httptest.NewRequest(http.MethodPost, "/", nil))
	for i := 0; i < pairingAccountFailures; i++ {
		rec := startPairRequest(t, acctH, devH, cookie, security.DeviceToken())
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("account failure %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
		// Keep the shared IP bucket below its independent cap.
		_, _ = d.DB.Exec(`DELETE FROM guess_attempts WHERE key = ?`, ipKey)
	}
	if rec := startPairRequest(t, acctH, devH, cookie, security.DeviceToken()); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("account cap: %d %s", rec.Code, rec.Body.String())
	}
	var count int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-account:"+accountIDForEmail(t, d, "limits@b.co")).Scan(&count); err != nil || count != pairingAccountFailures {
		t.Fatalf("persisted account failures=%d err=%v", count, err)
	}

	_, _ = d.DB.Exec(`DELETE FROM guess_attempts`)
	for i := 0; i < pairingIPFailures; i++ {
		rec := claimPairRequest(devH, security.DeviceToken())
		if rec.Code != http.StatusNotFound {
			t.Fatalf("IP failure %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if rec := claimPairRequest(devH, security.DeviceToken()); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("IP cap: %d %s", rec.Code, rec.Body.String())
	}
}

func accountIDForEmail(t *testing.T, d Deps, email string) string {
	t.Helper()
	var id string
	if err := d.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, email).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestPairingRequiresVerifiedAccount(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerUnverifiedAccount(t, acctH, "unverified@b.co")
	_, uid := mintDevice(t, d, "official")
	if rec := startPairRequest(t, acctH, devH, cookie, uid); rec.Code != http.StatusForbidden {
		t.Fatalf("unverified pair %d %s", rec.Code, rec.Body.String())
	}
}

func TestConcurrentInvalidClaimsCannotExceedIPFailureLimit(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	const attempts = 60
	recs := make([]*httptest.ResponseRecorder, attempts)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range recs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			recs[i] = claimPairRequest(devH, security.DeviceToken())
		}(i)
	}
	close(start)
	wg.Wait()

	invalid, limited := 0, 0
	for i, rec := range recs {
		switch rec.Code {
		case http.StatusNotFound:
			invalid++
		case http.StatusTooManyRequests:
			limited++
		default:
			t.Fatalf("attempt %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if invalid != pairingIPFailures || limited != attempts-pairingIPFailures {
		t.Fatalf("invalid=%d limited=%d, want %d and %d", invalid, limited, pairingIPFailures, attempts-pairingIPFailures)
	}
	var count int
	ip := ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`, "pair-ip:"+ip).Scan(&count); err != nil || count != pairingIPFailures {
		t.Fatalf("persisted failures=%d err=%v", count, err)
	}
}

func TestConcurrentStartPairInvalidGuessesCannotExceedAccountFailureLimit(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "parallel-start@b.co")
	verifyEmailFor(t, acctH, "parallel-start@b.co")
	const attempts = 24
	// Distinct unknown tokens so the per-token bucket does not trip first and
	// the account-wide limit is what is exercised under concurrency.
	bodies := make([][]byte, attempts)
	for i := range bodies {
		bodies[i], _ = json.Marshal(pairingInput{DeviceToken: security.DeviceToken()})
	}
	recs := make([]*httptest.ResponseRecorder, attempts)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range recs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			req := httptest.NewRequest(http.MethodPost, "/devices/pair", bytes.NewReader(bodies[i]))
			req.AddCookie(cookie)
			recs[i] = withVerifiedAccount(acctH, devH.StartPair, req)
		}(i)
	}
	close(start)
	wg.Wait()

	invalid, limited := 0, 0
	for i, rec := range recs {
		switch rec.Code {
		case http.StatusBadRequest:
			invalid++
		case http.StatusTooManyRequests:
			limited++
		default:
			t.Fatalf("attempt %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if invalid != pairingAccountFailures || limited != attempts-pairingAccountFailures {
		t.Fatalf("invalid=%d limited=%d, want %d and %d", invalid, limited, pairingAccountFailures, attempts-pairingAccountFailures)
	}
}

func TestConcurrentValidNoAttemptPollsAreAllRefunded(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	_, uid := mintDevice(t, d, "official")
	const attempts = 24
	recs := make([]*httptest.ResponseRecorder, attempts)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range recs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			recs[i] = claimPairRequest(devH, uid)
		}(i)
	}
	close(start)
	wg.Wait()
	for i, rec := range recs {
		if rec.Code != http.StatusNotFound {
			t.Fatalf("poll %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	var rows int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM guess_attempts WHERE key = ?`,
		"pair-ip:"+ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("valid no-attempt polls left %d rate-limit rows", rows)
	}
}

func TestConcurrentValidClaimsHaveOneWinner(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "parallel-claim@b.co")
	verifyEmailFor(t, acctH, "parallel-claim@b.co")
	_, uid := mintDevice(t, d, "official")
	body, _ := json.Marshal(pairingInput{DeviceToken: uid})
	startReq := httptest.NewRequest(http.MethodPost, "/devices/pair", bytes.NewReader(body))
	startReq.AddCookie(cookie)
	if rec := withVerifiedAccount(acctH, devH.StartPair, startReq); rec.Code != http.StatusOK {
		t.Fatalf("start pair %d %s", rec.Code, rec.Body.String())
	}

	const attempts = 12
	recs := make([]*httptest.ResponseRecorder, attempts)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range recs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			recs[i] = claimPairRequest(devH, uid)
		}(i)
	}
	close(start)
	wg.Wait()
	winners := 0
	for i, rec := range recs {
		switch rec.Code {
		case http.StatusOK:
			winners++
		case http.StatusNotFound, http.StatusTooManyRequests:
		default:
			t.Fatalf("claim %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if winners != 1 {
		t.Fatalf("successful claims=%d, want 1", winners)
	}
}

func TestLockedPairingStatusAndCancelIgnoreStaleIDs(t *testing.T) {
	d := testDeps(t)
	insertBareAccount(t, d, "acct_pair_old")
	insertBareAccount(t, d, "acct_pair_new")
	devID, _ := mintDevice(t, d, "official")
	now := time.Now().Unix()
	_, _ = d.DB.Exec(`INSERT INTO device_pairings (id, device_id, account_id, created_at, expires_at)
VALUES ('pair_stale', ?, 'acct_pair_old', ?, ?)`, devID, now, now-1)
	_, _ = d.DB.Exec(`UPDATE devices SET state = 'pairing', account_id = 'acct_pair_old' WHERE id = ?`, devID)
	_, _ = d.DB.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, devID)
	_, _ = d.DB.Exec(`INSERT INTO device_pairings (id, device_id, account_id, created_at, expires_at)
VALUES ('pair_live', ?, 'acct_pair_new', ?, ?)`, devID, now, now+300)
	_, _ = d.DB.Exec(`UPDATE devices SET state = 'pairing', account_id = 'acct_pair_new' WHERE id = ?`, devID)

	tx, err := d.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := database.LockDevice(tx, devID); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	status, _, found, err := lockedPairingStatus(tx, devID, "pair_stale", "acct_pair_old", now)
	if err != nil || found {
		_ = tx.Rollback()
		t.Fatalf("stale status found=%v status=%q err=%v", found, status, err)
	}
	cancelled, err := lockedCancelPairing(tx, devID, "pair_stale", "acct_pair_old")
	if err != nil || cancelled {
		_ = tx.Rollback()
		t.Fatalf("stale cancel cancelled=%v err=%v", cancelled, err)
	}
	cancelled, err = lockedCancelPairing(tx, devID, "pair_live", "acct_pair_old")
	if err != nil || cancelled {
		_ = tx.Rollback()
		t.Fatalf("wrong-account cancel cancelled=%v err=%v", cancelled, err)
	}
	status, _, found, err = lockedPairingStatus(tx, devID, "pair_live", "acct_pair_new", now)
	if err != nil || !found || status != "waiting" {
		_ = tx.Rollback()
		t.Fatalf("replacement status found=%v status=%q err=%v", found, status, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	var state, account, pairingID string
	if err := d.DB.QueryRow(`SELECT state, account_id FROM devices WHERE id = ?`, devID).Scan(&state, &account); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT id FROM device_pairings WHERE device_id = ?`, devID).Scan(&pairingID); err != nil {
		t.Fatal(err)
	}
	if state != "pairing" || account != "acct_pair_new" || pairingID != "pair_live" {
		t.Fatalf("stale request changed replacement: state=%s account=%s pairing=%s", state, account, pairingID)
	}
}

func TestClaimPairRevokedDeviceRefundsChargeAndStaysGeneric(t *testing.T) {
	d := testDeps(t)
	devH := DeviceHandler{Deps: d}
	id, uid := mintDevice(t, d, "official")
	if _, err := d.DB.Exec(`UPDATE devices SET state = 'revoked', revoked = 1 WHERE id = ?`, id); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < pairingIPFailures*2+1; i++ {
		if rec := claimPairRequest(devH, uid); rec.Code != http.StatusNotFound {
			t.Fatalf("revoked poll %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	ip := ClientIP(httptest.NewRequest(http.MethodPost, "/devices/pair/claim", nil))
	var failures int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM guess_attempts WHERE key = ?`, "pair-ip:"+ip).Scan(&failures); err != nil {
		t.Fatal(err)
	}
	if failures != 0 {
		t.Fatalf("revoked-device polling recorded %d failures", failures)
	}
}

func TestClaimAfterReopenKeepsNameAddressTunnelAndPort(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "claim-keep@b.co")
	verifyEmailFor(t, acctH, "claim-keep@b.co")
	devID, uid := mintDevice(t, d, "official")
	_, oldToken := pairDeviceForAccount(t, acctH, devH, cookie, uid)
	insertDeviceRemoteDetails(t, d, devID, "Shelf Luna", "shelf-luna", "tun_shelf", "sealed_shelf", 8123)

	if rec := reopenPairingRequest(t, acctH, devH, cookie, devID, "hunter22hunter1"); rec.Code != http.StatusOK {
		t.Fatalf("reopen %d %s", rec.Code, rec.Body.String())
	}
	claim := claimPairRequest(devH, uid)
	if claim.Code != http.StatusOK {
		t.Fatalf("claim after reopen %d %s", claim.Code, claim.Body.String())
	}
	var claimed map[string]any
	_ = json.Unmarshal(claim.Body.Bytes(), &claimed)
	newToken, _ := claimed["auth_token"].(string)
	if newToken == "" || newToken == oldToken || !security.ValidAuthToken(newToken) {
		t.Fatalf("claim after reopen issued %q (old %q)", newToken, oldToken)
	}

	var state, name, sub, tunnelID, tunnelToken, authHash, prevHash string
	var localPort, revoked int
	err := d.DB.QueryRow(`SELECT COALESCE(state,''), COALESCE(name,''), COALESCE(subdomain,''),
  COALESCE(tunnel_id,''), COALESCE(tunnel_token,''), local_port, revoked,
  COALESCE(auth_token_hash,''), COALESCE(previous_auth_token_hash,'')
 FROM devices WHERE id = ?`, devID).
		Scan(&state, &name, &sub, &tunnelID, &tunnelToken, &localPort, &revoked, &authHash, &prevHash)
	if err != nil {
		t.Fatal(err)
	}
	if state != "bound" || revoked != 0 {
		t.Fatalf("device after claim: state=%q revoked=%d", state, revoked)
	}
	if name != "Shelf Luna" || sub != "shelf-luna" || tunnelID != "tun_shelf" ||
		tunnelToken != "sealed_shelf" || localPort != 8123 {
		t.Fatalf("claim erased reopened details: name=%q sub=%q tunnel=%q token=%q port=%d",
			name, sub, tunnelID, tunnelToken, localPort)
	}
	if authHash != security.HashToken(newToken) || prevHash != "" {
		t.Fatalf("claim did not store the new credential: hash=%q previous=%q", authHash, prevHash)
	}
	assertDeviceBearerAccepted(t, devH, newToken)
	assertDeviceCredentialError(t, statusWithToken(devH, oldToken), http.StatusUnauthorized, "")
}

// A first-time pair still ends blank because every path that starts pairing
// clears the remote details before the claim. Claim itself no longer clears
// them, so this guards the assumption.
func TestFreshPairingClaimStartsBlank(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	devH := DeviceHandler{Deps: d}
	cookie := registerAccount(t, acctH, "claim-fresh@b.co")
	verifyEmailFor(t, acctH, "claim-fresh@b.co")
	devID, uid := mintDevice(t, d, "official")
	insertDeviceRemoteDetails(t, d, devID, "Stale name", "stale-address", "tun_stale", "sealed_stale", 8123)

	if rec := startPairRequest(t, acctH, devH, cookie, uid); rec.Code != http.StatusOK {
		t.Fatalf("start pair %d %s", rec.Code, rec.Body.String())
	}
	if claim := claimPairRequest(devH, uid); claim.Code != http.StatusOK {
		t.Fatalf("claim %d %s", claim.Code, claim.Body.String())
	}
	var name, sub, tunnelID, tunnelToken string
	var localPort int
	if err := d.DB.QueryRow(`SELECT COALESCE(name,''), COALESCE(subdomain,''), COALESCE(tunnel_id,''),
  COALESCE(tunnel_token,''), local_port FROM devices WHERE id = ?`, devID).
		Scan(&name, &sub, &tunnelID, &tunnelToken, &localPort); err != nil {
		t.Fatal(err)
	}
	if name != "" || sub != "" || tunnelID != "" || tunnelToken != "" || localPort != 8090 {
		t.Fatalf("fresh pairing kept stale details: name=%q sub=%q tunnel=%q token=%q port=%d",
			name, sub, tunnelID, tunnelToken, localPort)
	}
}

// A first-time attempt that lapses or is cancelled still ends unbound with no
// remote details and removes its attempt row, so onboarding can start again.
func TestFreshPairingWindowEndsUnbound(t *testing.T) {
	for _, ending := range []string{"lapse", "cancel"} {
		t.Run(ending, func(t *testing.T) {
			d := testDeps(t)
			acctH := AccountHandler{Deps: d}
			devH := DeviceHandler{Deps: d}
			const email = "fresh-lapse@b.co"
			cookie := registerAccount(t, acctH, email)
			verifyEmailFor(t, acctH, email)
			devID, uid := mintDevice(t, d, "official")
			insertDeviceRemoteDetails(t, d, devID, "Stale name", "stale-address", "tun_stale", "sealed_stale", 8123)

			start := startPairRequest(t, acctH, devH, cookie, uid)
			if start.Code != http.StatusOK {
				t.Fatalf("start pair %d %s", start.Code, start.Body.String())
			}
			var started map[string]any
			_ = json.Unmarshal(start.Body.Bytes(), &started)
			pairingID, _ := started["pairing_id"].(string)

			switch ending {
			case "lapse":
				_, _ = d.DB.Exec(`UPDATE device_pairings SET expires_at = ? WHERE id = ?`,
					time.Now().Unix()-1, pairingID)
				// The onboarding poll sees the window end as unbound, and a retry
				// finds no attempt left behind.
				rec := pairingStatusRequest(t, acctH, devH, cookie, pairingID)
				if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"unbound"`) {
					t.Fatalf("lapsed fresh status %d %s", rec.Code, rec.Body.String())
				}
				if again := pairingStatusRequest(t, acctH, devH, cookie, pairingID); again.Code != http.StatusNotFound {
					t.Fatalf("lapsed fresh retry %d %s", again.Code, again.Body.String())
				}
			case "cancel":
				req := httptest.NewRequest(http.MethodDelete, "/devices/pair/"+pairingID, nil)
				req.AddCookie(cookie)
				req = withChiParam(req, "pairingID", pairingID)
				if rec := withVerifiedAccount(acctH, devH.CancelPair, req); rec.Code != http.StatusOK {
					t.Fatalf("cancel %d %s", rec.Code, rec.Body.String())
				}
			}

			var state, name, sub, tunnelID, tunnelToken, hash string
			var account sql.NullString
			var localPort int
			if err := d.DB.QueryRow(`SELECT COALESCE(state,''), account_id, COALESCE(name,''),
  COALESCE(subdomain,''), COALESCE(tunnel_id,''), COALESCE(tunnel_token,''), local_port,
  COALESCE(auth_token_hash,'') FROM devices WHERE id = ?`, devID).
				Scan(&state, &account, &name, &sub, &tunnelID, &tunnelToken, &localPort, &hash); err != nil {
				t.Fatal(err)
			}
			if state != "unbound" || account.Valid || name != "" || sub != "" || tunnelID != "" ||
				tunnelToken != "" || localPort != 8090 || hash != "" {
				t.Fatalf("fresh %s kept details: state=%q account=%v name=%q sub=%q tunnel=%q token=%q port=%d hash=%q",
					ending, state, account, name, sub, tunnelID, tunnelToken, localPort, hash)
			}
			var rows int
			if err := d.DB.QueryRow(`SELECT COUNT(*) FROM device_pairings WHERE device_id = ?`, devID).Scan(&rows); err != nil || rows != 0 {
				t.Fatalf("fresh %s left %d pairing rows (err=%v)", ending, rows, err)
			}
		})
	}
}

func TestMintBatchRollsBackOnFailure(t *testing.T) {
	d := testDeps(t)
	// Make the third insert fail so the first two must roll back.
	if _, err := d.DB.Exec(`CREATE TRIGGER fail_third BEFORE INSERT ON devices
WHEN (SELECT COUNT(*) FROM devices) >= 2 BEGIN SELECT RAISE(ABORT, 'boom'); END`); err != nil {
		t.Skipf("trigger unsupported: %v", err)
	}
	if _, _, err := insertDeviceBatch(d.DB, "official", "", 3); err == nil {
		t.Fatal("expected batch failure")
	}
	var n int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM devices`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("batch left %d orphaned devices", n)
	}
}
