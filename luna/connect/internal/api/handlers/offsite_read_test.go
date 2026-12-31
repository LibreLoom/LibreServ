package handlers

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/store"
)

const (
	offsiteProtA = "11111111-1111-1111-1111-111111111111"
	offsiteProtB = "22222222-2222-2222-2222-222222222222"
	offsiteUserA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	offsiteUserB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	offsiteUserC = "cccccccccccccccccccccccccccccccc"
)

// offsiteReq builds a request with several chi URL params and the signed-in account in its context.
func offsiteReq(accountID, method, target string, params map[string]string) *http.Request {
	req := httptest.NewRequest(method, target, nil)
	rctx := chi.NewRouteContext()
	for k, v := range params {
		rctx.URLParams.Add(k, v)
	}
	ctx := context.WithValue(req.Context(), chi.RouteCtxKey, rctx)
	if accountID != "" {
		ctx = WithAccount(ctx, Account{ID: accountID, EmailVerified: true})
	}
	return req.WithContext(ctx)
}

// offsiteAccount registers an account and returns its id.
func offsiteAccount(t *testing.T, d Deps, email string) string {
	t.Helper()
	registerAccount(t, AccountHandler{Deps: d}, email)
	var id string
	if err := d.DB.QueryRow(`SELECT id FROM accounts WHERE email = ?`, email).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// offsiteLuna gives an account a Luna on a device it owns.
func offsiteLuna(t *testing.T, d Deps, accountID, lunaID, deviceName string) {
	t.Helper()
	devID, _ := mintDevice(t, d, "official")
	if _, err := d.DB.Exec(`UPDATE devices SET account_id = ?, name = ? WHERE id = ?`, accountID, deviceName, devID); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	entryID, err := ensureLunaEntryTx(d.DB, accountID, devID, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, entry_id, signing_public, purge_after, created_at)
VALUES (?, ?, ?, ?, '', 0, ?)`, accountID, lunaID, devID, entryID, now); err != nil {
		t.Fatal(err)
	}
}

// offsiteRecord stores one record blob and its index row.
func offsiteRecord(t *testing.T, d Deps, accountID, lunaID, kind, name string, data []byte) {
	t.Helper()
	if _, _, err := d.Store.Put(accountID, store.StorageSlot(lunaID), store.StorageRecordPath(kind, name), bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO storage_records (account_id, luna_id, kind, name, bytes, updated_at, storage_backend)
VALUES (?, ?, ?, ?, ?, ?, 'local')`, accountID, lunaID, kind, name, len(data), time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
}

// offsitePack stores one pack blob and its index row with a scope tag.
func offsitePack(t *testing.T, d Deps, accountID, lunaID, packID, scope string, data []byte) {
	t.Helper()
	if _, _, err := d.Store.Put(accountID, store.StorageSlot(lunaID), store.StoragePackPath(packID), bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO storage_packs (account_id, luna_id, id, scope, size, created_at, storage_backend)
VALUES (?, ?, ?, ?, ?, ?, 'local')`, accountID, lunaID, packID, scope, len(data), time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
}

func snapshotJSON(prot, tree string) []byte {
	return []byte(`{"record":{"protection_id":"` + prot + `","tree_pack_id":"` + tree + `"}}`)
}

func hexPack(c byte) string { return strings.Repeat(string(c), 64) }

func TestOffsiteListLunas(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	other := offsiteAccount(t, d, "other@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Living room drive")
	offsiteLuna(t, d, other, "their-luna", "Their drive")

	h := OffsiteReadHandler{Deps: d}
	rec := httptest.NewRecorder()
	h.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Lunas []struct {
			LunaID string `json:"luna_id"`
			Name   string `json:"name"`
			Linked bool   `json:"linked"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Lunas) != 1 || got.Lunas[0].LunaID != "home-luna" || got.Lunas[0].Name != "Living room drive" || !got.Lunas[0].Linked {
		t.Fatalf("owner should see only its own Luna, got %+v", got.Lunas)
	}

	empty := offsiteAccount(t, d, "empty@example.com")
	rec = httptest.NewRecorder()
	h.ListLunas(rec, offsiteReq(empty, http.MethodGet, "/offsite/lunas", nil))
	if !strings.Contains(rec.Body.String(), `"lunas":[]`) {
		t.Fatalf("empty list should encode as [], got %s", rec.Body.String())
	}
}

func TestOffsiteListLunasNeedsAccount(t *testing.T) {
	d := testDeps(t)
	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq("", http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status %d, want 401", rec.Code)
	}
}

func TestOffsiteListRecords(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Drive")
	offsiteRecord(t, d, owner, "home-luna", "snapshots", "snap-1.json", snapshotJSON(offsiteProtA, hexPack('c')))

	h := OffsiteReadHandler{Deps: d}
	rec := httptest.NewRecorder()
	h.ListRecords(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas/home-luna/records/snapshots",
		map[string]string{"lunaID": "home-luna", "kind": "snapshots"}))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Records []struct {
			Name string `json:"name"`
			Data string `json:"data"`
		} `json:"records"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Records) != 1 || got.Records[0].Name != "snap-1.json" {
		t.Fatalf("records %+v", got.Records)
	}
	raw, err := base64.StdEncoding.DecodeString(got.Records[0].Data)
	if err != nil || !bytes.Equal(raw, snapshotJSON(offsiteProtA, hexPack('c'))) {
		t.Fatalf("record bytes do not match: %v", err)
	}

	empty := offsiteAccount(t, d, "empty@example.com")
	rec = httptest.NewRecorder()
	h.ListRecords(rec, offsiteReq(empty, http.MethodGet, "/x", map[string]string{"lunaID": "home-luna", "kind": "snapshots"}))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other account must get 404, got %d", rec.Code)
	}
}

func TestOffsiteListRecordsNotFound(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Drive")
	h := OffsiteReadHandler{Deps: d}

	cases := map[string]map[string]string{
		"kind not browser-readable": {"lunaID": "home-luna", "kind": "users"},
		"unknown luna":              {"lunaID": "nope", "kind": "snapshots"},
		"bad luna id":               {"lunaID": "Bad_ID!", "kind": "snapshots"},
	}
	for name, params := range cases {
		rec := httptest.NewRecorder()
		h.ListRecords(rec, offsiteReq(owner, http.MethodGet, "/x", params))
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", name, rec.Code)
		}
	}
}

func TestOffsiteGetPack(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	other := offsiteAccount(t, d, "other@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Drive")
	data := []byte("pack bytes")
	offsitePack(t, d, owner, "home-luna", hexPack('a'), "", data)
	h := OffsiteReadHandler{Deps: d}

	rec := httptest.NewRecorder()
	h.GetPack(rec, offsiteReq(owner, http.MethodGet, "/x", map[string]string{"lunaID": "home-luna", "id": hexPack('a')}))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), data) {
		t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("content type %q", ct)
	}
	// A pack never changes, so the browser may keep it and must be told how big it is up front.
	if cc := rec.Header().Get("Cache-Control"); cc != "private, max-age=31536000, immutable" {
		t.Fatalf("cache control %q", cc)
	}
	if cl := rec.Header().Get("Content-Length"); cl != fmt.Sprint(len(data)) {
		t.Fatalf("content length %q, want %d", cl, len(data))
	}
	if etag := rec.Header().Get("ETag"); etag != `"`+hexPack('a')+`"` {
		t.Fatalf("etag %q", etag)
	}

	// Asking again with the pack's fingerprint sends nothing back at all.
	again := httptest.NewRecorder()
	againReq := offsiteReq(owner, http.MethodGet, "/x", map[string]string{"lunaID": "home-luna", "id": hexPack('a')})
	againReq.Header.Set("If-None-Match", `"`+hexPack('a')+`"`)
	h.GetPack(again, againReq)
	if again.Code != http.StatusNotModified {
		t.Fatalf("status %d, want 304", again.Code)
	}
	if again.Body.Len() != 0 {
		t.Fatalf("304 sent %d bytes", again.Body.Len())
	}

	cases := map[string]struct {
		acct   string
		params map[string]string
	}{
		"other account": {other, map[string]string{"lunaID": "home-luna", "id": hexPack('a')}},
		"bad pack id":   {owner, map[string]string{"lunaID": "home-luna", "id": "not-a-pack"}},
		"missing pack":  {owner, map[string]string{"lunaID": "home-luna", "id": hexPack('b')}},
		"unknown luna":  {owner, map[string]string{"lunaID": "nope", "id": hexPack('a')}},
	}
	for name, c := range cases {
		rec := httptest.NewRecorder()
		h.GetPack(rec, offsiteReq(c.acct, http.MethodGet, "/x", c.params))
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", name, rec.Code)
		}
	}
}

// noPrivateScopeReads fails the test when a pack read looks up a pscopes record.
type noPrivateScopeReads struct {
	store.Store
	t *testing.T
}

func (s noPrivateScopeReads) Get(accountID, deviceID, relPath string) (io.ReadCloser, error) {
	if strings.HasPrefix(relPath, store.StorageRecordPath("pscopes", "")) {
		s.t.Errorf("read %s for a pack that has no private scope", relPath)
	}
	return s.Store.Get(accountID, deviceID, relPath)
}

func TestOffsiteGetPackIgnoresScopesWithoutAPrivateRecord(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Drive")
	data := []byte("pack bytes")
	// A normal backup's pack carries an opaque scope tag, but has no pscopes record.
	offsitePack(t, d, owner, "home-luna", hexPack('a'), "backup-scope", data)
	d.Store = noPrivateScopeReads{Store: d.Store, t: t}

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.GetPack(rec, offsiteReq(owner, http.MethodGet, "/x",
		map[string]string{"lunaID": "home-luna", "id": hexPack('a')}))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), data) {
		t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
	}
}

func TestOffsiteRecordsBodyRead(t *testing.T) {
	// Guards the reader helpers against a blob that exists in the index but not on disk.
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Drive")
	if _, err := d.DB.Exec(`INSERT INTO storage_records (account_id, luna_id, kind, name, bytes, updated_at, storage_backend)
VALUES (?, 'home-luna', 'snapshots', 'ghost.json', 1, 0, 'local')`, owner); err != nil {
		t.Fatal(err)
	}
	recs, err := loadRecords(d, readScope{AccountID: owner, LunaID: "home-luna"}, "snapshots")
	if err != nil {
		t.Fatal(err)
	}
	if len(recs) != 0 {
		t.Fatalf("missing blob should be skipped, got %+v", recs)
	}
}

func TestListLunasReportsPurgeAndIgnoresOtherAccountDevice(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "purge@example.com")
	other := offsiteAccount(t, d, "purge-other@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Living room drive")
	offsiteLuna(t, d, owner, "spare-luna", "Spare drive")
	purgeAt := time.Now().Add(24 * time.Hour).Unix()
	if _, err := d.DB.Exec(`UPDATE luna_ids SET purge_after = ? WHERE account_id = ? AND luna_id = 'spare-luna'`, purgeAt, owner); err != nil {
		t.Fatal(err)
	}
	foreignDev, _ := mintDevice(t, d, "official")
	if _, err := d.DB.Exec(`UPDATE devices SET account_id = ?, name = 'Their drive' WHERE id = ?`, other, foreignDev); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE luna_ids SET device_id = ? WHERE account_id = ? AND luna_id = 'home-luna'`, foreignDev, owner); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Lunas []struct {
			LunaID     string `json:"luna_id"`
			Name       string `json:"name"`
			Linked     bool   `json:"linked"`
			PurgeAfter int64  `json:"purge_after"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	byID := map[string]int{}
	for i, l := range got.Lunas {
		byID[l.LunaID] = i
	}
	home, ok := byID["home-luna"]
	if !ok {
		t.Fatalf("home-luna missing from %+v", got.Lunas)
	}
	if got.Lunas[home].Linked || got.Lunas[home].Name != "" {
		t.Fatalf("device of another account leaked into the list: %+v", got.Lunas[home])
	}
	spare, ok := byID["spare-luna"]
	if !ok {
		t.Fatalf("spare-luna missing from %+v", got.Lunas)
	}
	if got.Lunas[spare].PurgeAfter != purgeAt || !got.Lunas[spare].Linked {
		t.Fatalf("spare-luna %+v, want purge_after %d", got.Lunas[spare], purgeAt)
	}
	if got.Lunas[home].PurgeAfter != 0 {
		t.Fatalf("home-luna purge_after %d, want 0", got.Lunas[home].PurgeAfter)
	}
}

func TestListLunasReportsZeroForPurgeInProgress(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "claimed@example.com")
	offsiteLuna(t, d, owner, "claimed-luna", "Claimed drive")
	if _, err := d.DB.Exec(`UPDATE luna_ids SET purge_after = -1 WHERE account_id = ? AND luna_id = 'claimed-luna'`, owner); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Lunas []struct {
			LunaID     string `json:"luna_id"`
			PurgeAfter int64  `json:"purge_after"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Lunas) != 1 {
		t.Fatalf("lunas %+v, want one", got.Lunas)
	}
	if got.Lunas[0].PurgeAfter != 0 {
		t.Fatalf("purge_after %d for a purge in progress, want 0", got.Lunas[0].PurgeAfter)
	}
}

// listedNames returns the names in a {"records": [...]} response.
func listedNames(t *testing.T, rec *httptest.ResponseRecorder) []string {
	t.Helper()
	var got struct {
		Records []struct {
			Name string `json:"name"`
		} `json:"records"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(got.Records))
	for _, r := range got.Records {
		names = append(names, r.Name)
	}
	return names
}

func TestOffsitePrivateScopesAndSnapshotsNeedSession(t *testing.T) {
	d, acct, lunaPriv, authPub, authPriv := privFixture(t)
	privWriteScope(t, d, acct, "main", privNsA, authPub, lunaPriv)
	privWriteScope(t, d, acct, "other", privNsB, authPub, lunaPriv)
	offsiteRecord(t, d, acct, privTestLuna, "psnapshots", "main.0123", []byte("a"))
	offsiteRecord(t, d, acct, privTestLuna, "psnapshots", "other.0123", []byte("b"))
	h := OffsiteReadHandler{Deps: d}
	var listNS func(token, kind, namespace string) *httptest.ResponseRecorder
	list := func(token, kind string) *httptest.ResponseRecorder {
		return listNS(token, kind, "")
	}
	listNS = func(token, kind, namespace string) *httptest.ResponseRecorder {
		target := "/x"
		if namespace != "" {
			target += "?namespace=" + namespace
		}
		req := offsiteReq(acct, http.MethodGet, target, map[string]string{"lunaID": privTestLuna, "kind": kind})
		if token != "" {
			req.Header.Set(privateTokenHeader, token)
		}
		rec := httptest.NewRecorder()
		h.ListRecords(rec, req)
		return rec
	}

	rec := list("", "pscopes")
	if rec.Code != http.StatusOK {
		t.Fatalf("pscopes status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 0 {
		t.Fatalf("pscopes without a namespace = %v; want none", names)
	}
	if names := listedNames(t, listNS("", "pscopes", privNsA)); len(names) != 1 || names[0] != "main" {
		t.Fatalf("pscopes for namespace A = %v; want [main]", names)
	}
	if names := listedNames(t, listNS("", "pscopes", "cccccccccccccccccccccccccccccccc")); len(names) != 0 {
		t.Fatalf("pscopes for an unused namespace = %v; want none", names)
	}

	if rec := list("", "psnapshots"); rec.Code != http.StatusForbidden {
		t.Fatalf("psnapshots without token status %d; want 403", rec.Code)
	}
	if rec := list("not-a-token", "psnapshots"); rec.Code != http.StatusForbidden {
		t.Fatalf("psnapshots with bad token status %d; want 403", rec.Code)
	}

	s := readScope{AccountID: acct, LunaID: privTestLuna}
	now := time.Now()
	ch, err := newPrivateChallenge(d, s, "", now)
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := openPrivateSession(d, s, "", "main", ch, privSign(t, authPriv, "main", ch), now)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	rec = list(token, "psnapshots")
	if rec.Code != http.StatusOK {
		t.Fatalf("psnapshots with token status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 1 || names[0] != "main.0123" {
		t.Fatalf("psnapshots with main session = %v; want [main.0123]", names)
	}
}

func TestOffsitePrivatePackNeedsSessionForItsScope(t *testing.T) {
	d, acct, lunaPriv, authPub, authPriv := privFixture(t)
	privWriteScope(t, d, acct, "main", "user_a", authPub, lunaPriv)
	privWriteScope(t, d, acct, "other", "user_b", authPub, lunaPriv)
	offsitePack(t, d, acct, privTestLuna, hexPack('f'), "main", []byte("private pack"))
	h := OffsiteReadHandler{Deps: d}
	get := func(token string) *httptest.ResponseRecorder {
		req := offsiteReq(acct, http.MethodGet, "/x", map[string]string{"lunaID": privTestLuna, "id": hexPack('f')})
		if token != "" {
			req.Header.Set(privateTokenHeader, token)
		}
		rec := httptest.NewRecorder()
		h.GetPack(rec, req)
		return rec
	}

	if rec := get(""); rec.Code != http.StatusForbidden {
		t.Fatalf("private pack without token status %d; want 403", rec.Code)
	}

	s := readScope{AccountID: acct, LunaID: privTestLuna}
	now := time.Now()
	ch, err := newPrivateChallenge(d, s, "", now)
	if err != nil {
		t.Fatal(err)
	}
	otherToken, _, err := openPrivateSession(d, s, "", "other", ch, privSign(t, authPriv, "other", ch), now)
	if err != nil {
		t.Fatalf("open other: %v", err)
	}
	if rec := get(otherToken); rec.Code != http.StatusForbidden {
		t.Fatalf("pack of scope main with session for other status %d; want 403", rec.Code)
	}

	ch, err = newPrivateChallenge(d, s, "", now)
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := openPrivateSession(d, s, "", "main", ch, privSign(t, authPriv, "main", ch), now)
	if err != nil {
		t.Fatalf("open main: %v", err)
	}
	rec := get(token)
	if rec.Code != http.StatusOK || rec.Body.String() != "private pack" {
		t.Fatalf("private pack with session status %d body %q", rec.Code, rec.Body.String())
	}
}

func TestListLunasMarksIdentitiesBeforeAReset(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "reset@example.com")
	offsiteLuna(t, d, owner, "old-luna", "Living room drive")
	var devID string
	if err := d.DB.QueryRow(`SELECT device_id FROM luna_ids WHERE luna_id = 'old-luna'`).Scan(&devID); err != nil {
		t.Fatal(err)
	}
	// A factory reset minted a newer identity on the same device.
	if _, err := d.DB.Exec(`UPDATE luna_ids SET created_at = created_at - 100 WHERE luna_id = 'old-luna'`); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, purge_after, created_at)
VALUES (?, 'new-luna', ?, '', 0, ?)`, owner, devID, time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	offsiteLuna(t, d, owner, "other-luna", "Spare drive")

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	var got struct {
		Lunas []struct {
			LunaID      string `json:"luna_id"`
			BeforeReset bool   `json:"before_reset"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"old-luna": true, "new-luna": false, "other-luna": false}
	if len(got.Lunas) != 3 {
		t.Fatalf("got %+v", got.Lunas)
	}
	for _, l := range got.Lunas {
		if l.BeforeReset != want[l.LunaID] {
			t.Fatalf("%s before_reset = %v", l.LunaID, l.BeforeReset)
		}
	}
}

func TestListLunasKeepsStoredNameWhenLinkedDeviceHasNone(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "stored-name@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Living room drive")
	if _, err := d.DB.Exec(`UPDATE luna_ids SET name = 'Living room drive' WHERE account_id = ? AND luna_id = 'home-luna'`, owner); err != nil {
		t.Fatal(err)
	}
	// Revoke and recover clear devices.name while the Luna stays linked.
	if _, err := d.DB.Exec(`UPDATE devices SET name = NULL WHERE id =
 (SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna')`, owner); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Lunas []struct {
			LunaID string `json:"luna_id"`
			Name   string `json:"name"`
			Linked bool   `json:"linked"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Lunas) != 1 || !got.Lunas[0].Linked {
		t.Fatalf("lunas %+v, want the one linked Luna", got.Lunas)
	}
	if got.Lunas[0].Name != "Living room drive" {
		t.Fatalf("linked Luna with no device name shows %q, want the stored name", got.Lunas[0].Name)
	}
}

func TestListLunasKeepsPastLunasAfterUnbind(t *testing.T) {
	d := testDeps(t)
	owner := offsiteAccount(t, d, "past@example.com")
	offsiteLuna(t, d, owner, "old-luna", "Living room drive")
	var devID string
	if err := d.DB.QueryRow(`SELECT device_id FROM luna_ids WHERE luna_id = 'old-luna'`).Scan(&devID); err != nil {
		t.Fatal(err)
	}
	// A factory reset minted a newer identity on the same device, and the device
	// was renamed before it left the account. Each identity keeps its own name;
	// the newest one takes the device's current name.
	if _, err := d.DB.Exec(`UPDATE luna_ids SET name = 'Living room drive', created_at = created_at - 100 WHERE luna_id = 'old-luna'`); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, name, purge_after, created_at)
VALUES (?, 'new-luna', ?, '', 'Spare drive', 0, ?)`, owner, devID, time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE devices SET name = 'Hallway drive' WHERE id = ?`, devID); err != nil {
		t.Fatal(err)
	}
	offsitePack(t, d, owner, "old-luna", hexPack('a'), "", []byte("old pack"))
	offsiteRecord(t, d, owner, "old-luna", "snapshots", "snap-old.json", snapshotJSON(offsiteProtA, hexPack('a')))
	offsitePack(t, d, owner, "new-luna", hexPack('b'), "", []byte("new pack"))
	offsiteRecord(t, d, owner, "new-luna", "snapshots", "snap-new.json", snapshotJSON(offsiteProtB, hexPack('b')))

	if err := unbindDevice(d, Device{ID: devID}, owner); err != nil {
		t.Fatal(err)
	}

	var lunas, packs, records int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM luna_ids WHERE account_id = ?`, owner).Scan(&lunas); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM storage_packs WHERE account_id = ?`, owner).Scan(&packs); err != nil {
		t.Fatal(err)
	}
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM storage_records WHERE account_id = ?`, owner).Scan(&records); err != nil {
		t.Fatal(err)
	}
	if lunas != 2 || packs != 2 || records != 2 {
		t.Fatalf("after unbind: %d luna_ids, %d packs, %d records; want 2 each", lunas, packs, records)
	}

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.ListLunas(rec, offsiteReq(owner, http.MethodGet, "/offsite/lunas", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Lunas []struct {
			LunaID      string `json:"luna_id"`
			Name        string `json:"name"`
			Linked      bool   `json:"linked"`
			BeforeReset bool   `json:"before_reset"`
			UnlinkedAt  int64  `json:"unlinked_at"`
			PurgeAfter  int64  `json:"purge_after"`
			Size        int64  `json:"size"`
		} `json:"lunas"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Lunas) != 2 {
		t.Fatalf("lunas %+v, want both identities", got.Lunas)
	}
	byID := map[string]int{}
	for i, l := range got.Lunas {
		byID[l.LunaID] = i
	}
	wantNames := map[string]string{"old-luna": "Living room drive", "new-luna": "Hallway drive"}
	for id, name := range wantNames {
		i, ok := byID[id]
		if !ok {
			t.Fatalf("%s missing from %+v", id, got.Lunas)
		}
		l := got.Lunas[i]
		if l.Name != name {
			t.Errorf("%s name = %q, want %q", id, l.Name, name)
		}
		if l.Linked {
			t.Errorf("%s still linked after unbind", id)
		}
		if l.UnlinkedAt == 0 {
			t.Errorf("%s unlinked_at = 0, want the unbind date", id)
		}
		if l.PurgeAfter != 0 {
			t.Errorf("%s purge_after = %d, want 0: unbinding schedules no purge", id, l.PurgeAfter)
		}
		if l.Size == 0 {
			t.Errorf("%s size = 0, want its stored packs and records", id)
		}
	}
	if !got.Lunas[byID["old-luna"]].BeforeReset {
		t.Error("old-luna should still be marked before_reset")
	}
}
