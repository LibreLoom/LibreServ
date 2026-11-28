package handlers

import (
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

// deleteLunaRequest posts a body to the account's delete route with the signed-in
// session and the Luna id in the route context.
func deleteLunaRequest(acctH AccountHandler, h CloudReadHandler, cookie *http.Cookie, lunaID, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/cloud/lunas/"+lunaID+"/delete", strings.NewReader(body))
	req.AddCookie(cookie)
	req = withChiParam(req, "lunaID", lunaID)
	return withVerifiedAccount(acctH, h.DeleteLuna, req)
}

// deleteLunaAccount registers, verifies and returns one account with its session.
func deleteLunaAccount(t *testing.T, d Deps, acctH AccountHandler, email string) (*http.Cookie, string) {
	t.Helper()
	cookie := registerAccount(t, acctH, email)
	verifyEmailFor(t, acctH, email)
	return cookie, accountIDForEmail(t, d, email)
}

func deleteLunaRowCount(t *testing.T, d Deps, query string, args ...any) int {
	t.Helper()
	var n int
	if err := d.DB.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func assertBlobGone(t *testing.T, d Deps, accountID, lunaID, path string) {
	t.Helper()
	rc, err := d.Store.Get(accountID, store.StorageSlot(lunaID), path)
	if err == nil {
		rc.Close()
		t.Fatalf("object %s is still in the store", path)
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("object %s: %v", path, err)
	}
}

func assertBlobThere(t *testing.T, d Deps, accountID, lunaID, path string) {
	t.Helper()
	rc, err := d.Store.Get(accountID, store.StorageSlot(lunaID), path)
	if err != nil {
		t.Fatalf("object %s is missing: %v", path, err)
	}
	rc.Close()
}

func TestDeleteLunaRequiresAccountPassword(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-password@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")
	cloudPack(t, d, owner, "home-luna", hexPack('a'), "", []byte("pack bytes"))

	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{}`)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Enter your account password") {
		t.Fatalf("missing password %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing password cache-control %q", rec.Header().Get("Cache-Control"))
	}

	rec = deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"not-the-password-1"}`)
	if rec.Code != http.StatusForbidden || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("wrong password %d cache-control=%q %s", rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "These backups were not deleted") {
		t.Fatalf("wrong-password copy: %s", rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 1 {
		t.Fatalf("luna_ids rows after a refused delete = %d, want 1", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 1 {
		t.Fatalf("packs after a refused delete = %d, want 1", n)
	}
	assertBlobThere(t, d, owner, "home-luna", store.StoragePackPath(hexPack('a')))
	var failures int
	if err := d.DB.QueryRow(`SELECT count FROM guess_attempts WHERE key = ?`,
		signInAccountKey("customer", "delete-password@b.co")).Scan(&failures); err != nil || failures != 1 {
		t.Fatalf("wrong-password failures=%d err=%v", failures, err)
	}
}

func TestDeleteLunaThrottlesWrongPasswords(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-throttle@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")

	for i := 0; i < authAttemptMax; i++ {
		rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"not-the-password-1"}`)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("wrong attempt %d: %d %s", i+1, rec.Code, rec.Body.String())
		}
	}
	// The shared sign-in limit stops a correct password too, exactly like Recover.
	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("correct password past the limit: %d %s", rec.Code, rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 1 {
		t.Fatalf("throttled delete changed the identity: %d rows", n)
	}
}

func TestDeleteLunaRefusesAnIdentityOnAnotherAccount(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-owner@b.co")
	other := cloudAccount(t, d, "delete-other@b.co")
	cloudLuna(t, d, other, "their-luna", "Their drive")
	cloudPack(t, d, other, "their-luna", hexPack('a'), "", []byte("their pack"))

	rec := deleteLunaRequest(acctH, h, cookie, "their-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other account identity %d %s", rec.Code, rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'their-luna'`, other); n != 1 {
		t.Fatalf("other account identity rows = %d, want 1", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ?`, owner); n != 0 {
		t.Fatalf("owner picked up %d rows", n)
	}
	assertBlobThere(t, d, other, "their-luna", store.StoragePackPath(hexPack('a')))
}

func TestDeleteLunaRefusesTheCurrentIdentityOfALinkedLuna(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-linked@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")
	var devID, codeHash string
	if err := d.DB.QueryRow(`SELECT l.device_id, COALESCE(d.code_hash,'') FROM luna_ids l
JOIN devices d ON d.id = l.device_id WHERE l.luna_id = 'home-luna'`).Scan(&devID, &codeHash); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "home-luna", hexPack('a'), "", []byte("pack"))
	cloudRecord(t, d, owner, "home-luna", "snapshots", "snap-1.json", snapshotJSON(cloudProtA, hexPack('a')))
	if _, err := d.DB.Exec(`INSERT INTO storage_pending_deletes (account_id, luna_id, path, storage_backend, size, delete_after)
VALUES (?, 'home-luna', ?, 'local', 1, 1)`, owner, store.StoragePackPath(hexPack('d'))); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.Store.Put(owner, store.StorageSlot("home-luna"), store.StoragePackPath(hexPack('d')), strings.NewReader("gone soon")); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO share_links (id, account_id, luna_id, token_hash, scope_kind, scope_value, created_at, expires_at)
VALUES ('sl_linked', ?, 'home-luna', 'hash_linked', 'pack', 'p', 1, 2)`, owner); err != nil {
		t.Fatal(err)
	}

	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("linked identity %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "A Luna that is still on this account keeps its backups.") ||
		!strings.Contains(rec.Body.String(), "Disconnect it on the Luna Connect website first.") {
		t.Fatalf("linked refusal copy: %s", rec.Body.String())
	}
	for _, table := range []string{"luna_ids", "storage_packs", "storage_records", "storage_pending_deletes", "share_links"} {
		if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM `+table+` WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n == 0 {
			t.Fatalf("%s rows removed by a refused delete", table)
		}
	}
	var storedHash, storedOwner string
	if err := d.DB.QueryRow(`SELECT COALESCE(code_hash,''), COALESCE(account_id,'') FROM devices WHERE id = ?`, devID).
		Scan(&storedHash, &storedOwner); err != nil {
		t.Fatal(err)
	}
	if storedHash != codeHash || storedOwner != owner {
		t.Fatalf("refused delete changed the device: hash=%q owner=%q", storedHash, storedOwner)
	}
	assertBlobThere(t, d, owner, "home-luna", store.StoragePackPath(hexPack('a')))
	assertBlobThere(t, d, owner, "home-luna", store.StoragePackPath(hexPack('d')))
}

func TestDeleteLunaDeletesAnUnlinkedIdentity(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-past@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")
	cloudLuna(t, d, owner, "spare-luna", "Spare drive")
	var devID, codeHash string
	if err := d.DB.QueryRow(`SELECT l.device_id, COALESCE(d.code_hash,'') FROM luna_ids l
JOIN devices d ON d.id = l.device_id WHERE l.luna_id = 'home-luna'`).Scan(&devID, &codeHash); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "home-luna", hexPack('a'), "", []byte("old pack"))
	cloudRecord(t, d, owner, "home-luna", "snapshots", "snap-1.json", snapshotJSON(cloudProtA, hexPack('a')))
	if _, err := d.DB.Exec(`INSERT INTO storage_pending_deletes (account_id, luna_id, path, storage_backend, size, delete_after)
VALUES (?, 'home-luna', ?, 'local', 1, 1)`, owner, store.StoragePackPath(hexPack('c'))); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.Store.Put(owner, store.StorageSlot("home-luna"), store.StoragePackPath(hexPack('c')), strings.NewReader("waiting")); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO share_links (id, account_id, luna_id, token_hash, scope_kind, scope_value, created_at, expires_at)
VALUES ('sl_past', ?, 'home-luna', 'hash_past', 'pack', 'p', 1, 2)`, owner); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "spare-luna", hexPack('b'), "", []byte("spare pack"))

	if err := unbindDevice(d, Device{ID: devID}, owner); err != nil {
		t.Fatal(err)
	}

	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"deleted":true`) {
		t.Fatalf("past identity %d %s", rec.Code, rec.Body.String())
	}
	for _, table := range []string{"luna_ids", "storage_packs", "storage_records", "storage_pending_deletes", "share_links"} {
		if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM `+table+` WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 0 {
			t.Fatalf("%s rows for the deleted identity = %d, want none", table, n)
		}
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'spare-luna'`, owner); n != 1 {
		t.Fatalf("spare identity rows = %d, want 1", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'spare-luna'`, owner); n != 1 {
		t.Fatalf("spare identity packs = %d, want 1", n)
	}
	assertBlobGone(t, d, owner, "home-luna", store.StoragePackPath(hexPack('a')))
	assertBlobGone(t, d, owner, "home-luna", store.StorageRecordPath("snapshots", "snap-1.json"))
	assertBlobGone(t, d, owner, "home-luna", store.StoragePackPath(hexPack('c')))
	assertBlobThere(t, d, owner, "spare-luna", store.StoragePackPath(hexPack('b')))

	// The Luna itself stays: only its past backups were deleted, not the device or its token.
	var storedHash string
	if err := d.DB.QueryRow(`SELECT COALESCE(code_hash,'') FROM devices WHERE id = ?`, devID).Scan(&storedHash); err != nil {
		t.Fatalf("device row was deleted: %v", err)
	}
	if storedHash != codeHash {
		t.Fatalf("device token hash changed to %q, want %q", storedHash, codeHash)
	}
}

func TestDeleteLunaAllowsAnIdentityFromBeforeAReset(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-reset@b.co")
	cloudLuna(t, d, owner, "old-luna", "Living room drive")
	var devID string
	if err := d.DB.QueryRow(`SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'old-luna'`, owner).Scan(&devID); err != nil {
		t.Fatal(err)
	}
	// A factory reset minted a newer identity on the same device.
	if _, err := d.DB.Exec(`UPDATE luna_ids SET created_at = created_at - 100 WHERE account_id = ? AND luna_id = 'old-luna'`, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, purge_after, created_at)
VALUES (?, 'new-luna', ?, '', 0, ?)`, owner, devID, time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "old-luna", hexPack('a'), "", []byte("old pack"))
	cloudPack(t, d, owner, "new-luna", hexPack('b'), "", []byte("new pack"))

	rec := deleteLunaRequest(acctH, h, cookie, "old-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("before-reset identity %d %s", rec.Code, rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'old-luna'`, owner); n != 0 {
		t.Fatalf("old identity rows = %d, want none", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'new-luna'`, owner); n != 1 {
		t.Fatalf("current identity rows = %d, want 1", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'new-luna'`, owner); n != 1 {
		t.Fatalf("current identity packs = %d, want 1", n)
	}
	assertBlobGone(t, d, owner, "old-luna", store.StoragePackPath(hexPack('a')))
	assertBlobThere(t, d, owner, "new-luna", store.StoragePackPath(hexPack('b')))

	// The current identity on the same device is still refused.
	rec = deleteLunaRequest(acctH, h, cookie, "new-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("current identity after reset %d %s", rec.Code, rec.Body.String())
	}
}

// A purge_after of -1 is only ever left behind by a purge that crashed, since a
// live purge holds the account storage lock for its whole transaction. The
// account's delete therefore claims it like any other value and finishes it.
func TestDeleteLunaClaimsAClaimLeftByACrashedPurge(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	h := CloudReadHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-stale@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")
	var devID string
	if err := d.DB.QueryRow(`SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner).Scan(&devID); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "home-luna", hexPack('a'), "", []byte("pack"))
	if err := unbindDevice(d, Device{ID: devID}, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE luna_ids SET purge_after = -1 WHERE account_id = ? AND luna_id = 'home-luna'`, owner); err != nil {
		t.Fatal(err)
	}

	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"deleted":true`) {
		t.Fatalf("stale claim %d %s", rec.Code, rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 0 {
		t.Fatalf("identity rows after the delete = %d, want none", n)
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM storage_packs WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 0 {
		t.Fatalf("pack rows after the delete = %d, want none", n)
	}
	assertBlobGone(t, d, owner, "home-luna", store.StoragePackPath(hexPack('a')))
}

// failingDeleteStore fails every blob delete, like a backend that cannot be reached.
type failingDeleteStore struct {
	store.Store
}

func (s failingDeleteStore) Delete(_, _, _ string) error {
	return errors.New("backend down")
}

func TestDeleteLunaReportsAFailingStoreAndKeepsTheBackups(t *testing.T) {
	d := testDeps(t)
	acctH := AccountHandler{Deps: d}
	cookie, owner := deleteLunaAccount(t, d, acctH, "delete-store@b.co")
	cloudLuna(t, d, owner, "home-luna", "Living room drive")
	var devID string
	if err := d.DB.QueryRow(`SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner).Scan(&devID); err != nil {
		t.Fatal(err)
	}
	cloudPack(t, d, owner, "home-luna", hexPack('a'), "", []byte("pack"))
	cloudRecord(t, d, owner, "home-luna", "snapshots", "snap-1.json", snapshotJSON(cloudProtA, hexPack('a')))
	if err := unbindDevice(d, Device{ID: devID}, owner); err != nil {
		t.Fatal(err)
	}
	d.Store = failingDeleteStore{Store: d.Store}
	h := CloudReadHandler{Deps: d}

	rec := deleteLunaRequest(acctH, h, cookie, "home-luna", `{"password":"hunter22hunter1"}`)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("failing store %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Could not delete these backups. Try again.") {
		t.Fatalf("failing store copy: %s", rec.Body.String())
	}
	if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 1 {
		t.Fatalf("identity rows after a failed delete = %d, want 1", n)
	}
	for _, table := range []string{"storage_packs", "storage_records"} {
		if n := deleteLunaRowCount(t, d, `SELECT COUNT(*) FROM `+table+` WHERE account_id = ? AND luna_id = 'home-luna'`, owner); n != 1 {
			t.Fatalf("%s rows after a failed delete = %d, want 1", table, n)
		}
	}
	assertBlobThere(t, d, owner, "home-luna", store.StoragePackPath(hexPack('a')))
	assertBlobThere(t, d, owner, "home-luna", store.StorageRecordPath("snapshots", "snap-1.json"))
}
