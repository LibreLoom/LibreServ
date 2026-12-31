package handlers

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/security"
)

// shareFixture makes an owner account with one Luna named "Living room drive".
func shareFixture(t *testing.T) (Deps, string) {
	t.Helper()
	d := testDeps(t)
	owner := offsiteAccount(t, d, "owner@example.com")
	offsiteLuna(t, d, owner, "home-luna", "Living room drive")
	return d, owner
}

// shareReq is offsiteReq with a body and an optional X-Share-Token header.
func shareReq(accountID, method, target, body string, params map[string]string, token string) *http.Request {
	req := offsiteReq(accountID, method, target, params)
	req.Body = io.NopCloser(strings.NewReader(body))
	if token != "" {
		req.Header.Set(shareTokenHeader, token)
	}
	return req
}

func shareBody() string {
	return `{"luna_id":"home-luna"}`
}

// createShare makes a link and returns its id and token, failing the test on any error.
func createShare(t *testing.T, d Deps, accountID, body string) (string, string) {
	t.Helper()
	rec := httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Create(rec, shareReq(accountID, http.MethodPost, "/x", body, nil, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got.ID, got.Token
}

func fetchShareInfo(d Deps, token string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Info(rec, shareReq("", http.MethodGet, "/api/v1/share", "", nil, token))
	return rec
}

func TestShareCreateStoresOnlyHash(t *testing.T) {
	d, owner := shareFixture(t)
	id, token := createShare(t, d, owner, shareBody())

	if len(token) != 43 {
		t.Fatalf("token length %d, want 43", len(token))
	}
	var hash string
	if err := d.DB.QueryRow(`SELECT token_hash FROM share_links WHERE id = ?`, id).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if hash != security.HashToken(token) || len(hash) != 64 || hash == token {
		t.Fatalf("stored hash %q is not sha256 of the token", hash)
	}
}

func TestShareInfoShowsLunaAndSender(t *testing.T) {
	d, owner := shareFixture(t)
	id, token := createShare(t, d, owner, shareBody())

	rec := fetchShareInfo(d, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("cache-control %q, want no-store", cc)
	}
	var got struct {
		LunaID   string `json:"luna_id"`
		LunaName string `json:"luna_name"`
		SentBy   string `json:"sent_by"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.LunaID != "home-luna" || got.LunaName != "Living room drive" || got.SentBy != "owner@example.com" {
		t.Fatalf("info %+v", got)
	}

	var opened int64
	if err := d.DB.QueryRow(`SELECT last_opened_at FROM share_links WHERE id = ?`, id).Scan(&opened); err != nil {
		t.Fatal(err)
	}
	if opened == 0 {
		t.Fatal("opening the link did not set last_opened_at")
	}
}

func TestShareInfoPrefersDeviceNameThenStoredName(t *testing.T) {
	d, owner := shareFixture(t)
	if _, err := d.DB.Exec(`UPDATE luna_ids SET name = 'Living room drive' WHERE account_id = ? AND luna_id = 'home-luna'`, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE devices SET name = 'Kitchen Luna' WHERE id =
	(SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna')`, owner); err != nil {
		t.Fatal(err)
	}
	_, token := createShare(t, d, owner, shareBody())
	if got := shareInfoName(t, d, token); got != "Kitchen Luna" {
		t.Fatalf("luna_name %q, want the device's current name", got)
	}

	// A revoked or recovered Luna clears devices.name; the stored name still shows.
	if _, err := d.DB.Exec(`UPDATE devices SET name = NULL WHERE id =
	(SELECT device_id FROM luna_ids WHERE account_id = ? AND luna_id = 'home-luna')`, owner); err != nil {
		t.Fatal(err)
	}
	_, token = createShare(t, d, owner, shareBody())
	if got := shareInfoName(t, d, token); got != "Living room drive" {
		t.Fatalf("luna_name %q, want the stored name when the device has none", got)
	}
}

func shareInfoName(t *testing.T, d Deps, token string) string {
	t.Helper()
	rec := fetchShareInfo(d, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		LunaName string `json:"luna_name"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got.LunaName
}

func TestShareDeadLinksGetSameNotFound(t *testing.T) {
	d, owner := shareFixture(t)

	_, expiredTok := createShare(t, d, owner, shareBody())
	expiredID := ""
	if err := d.DB.QueryRow(`SELECT id FROM share_links WHERE token_hash = ?`, security.HashToken(expiredTok)).Scan(&expiredID); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE share_links SET expires_at = ? WHERE id = ?`, time.Now().Add(-time.Hour).Unix(), expiredID); err != nil {
		t.Fatal(err)
	}

	revokedID, revokedTok := createShare(t, d, owner, shareBody())
	rec := httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Revoke(rec, shareReq(owner, http.MethodDelete, "/x", "", map[string]string{"id": revokedID}, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("revoke status %d: %s", rec.Code, rec.Body.String())
	}

	unknownTok := strings.Repeat("x", 43)
	var want string
	for name, tok := range map[string]string{"expired": expiredTok, "revoked": revokedTok, "unknown": unknownTok} {
		rec := fetchShareInfo(d, tok)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s: status %d, want 404", name, rec.Code)
		}
		if want == "" {
			want = rec.Body.String()
		} else if rec.Body.String() != want {
			t.Fatalf("%s: body %q differs from %q", name, rec.Body.String(), want)
		}
	}
	if !strings.Contains(want, shareGoneMessage) {
		t.Fatalf("404 body %q lacks the shared message", want)
	}
}

func TestShareRevokeOnlyOwnAccount(t *testing.T) {
	d, owner := shareFixture(t)
	other := offsiteAccount(t, d, "other@example.com")
	id, token := createShare(t, d, owner, shareBody())

	rec := httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Revoke(rec, shareReq(other, http.MethodDelete, "/x", "", map[string]string{"id": id}, ""))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("other account revoke status %d, want 404", rec.Code)
	}
	if rec := fetchShareInfo(d, token); rec.Code != http.StatusOK {
		t.Fatalf("link died after another account's revoke: status %d", rec.Code)
	}
}

func TestShareCreateReplacesTheLunaLink(t *testing.T) {
	d, owner := shareFixture(t)
	firstID, firstTok := createShare(t, d, owner, shareBody())
	secondID, secondTok := createShare(t, d, owner, shareBody())

	if rec := fetchShareInfo(d, firstTok); rec.Code != http.StatusNotFound {
		t.Fatalf("old link status %d, want 404", rec.Code)
	}
	if rec := fetchShareInfo(d, secondTok); rec.Code != http.StatusOK {
		t.Fatalf("new link status %d: %s", rec.Code, rec.Body.String())
	}
	var active int
	if err := d.DB.QueryRow(`SELECT COUNT(*) FROM share_links WHERE account_id = ? AND luna_id = 'home-luna' AND revoked_at = 0`,
		owner).Scan(&active); err != nil {
		t.Fatal(err)
	}
	if active != 1 {
		t.Fatalf("active links = %d, want 1", active)
	}
	var revoked int64
	if err := d.DB.QueryRow(`SELECT revoked_at FROM share_links WHERE id = ?`, firstID).Scan(&revoked); err != nil {
		t.Fatal(err)
	}
	if revoked == 0 {
		t.Fatal("the replaced link was not marked off")
	}
	if firstID == secondID {
		t.Fatal("replacement reused the old link id")
	}
}

func TestShareRecordsAndPacksReachWholeLuna(t *testing.T) {
	d, owner := shareFixture(t)
	// Two people's backups live on one Luna. A per-Luna link returns both;
	// the recovery phrase decides in the browser what decrypts.
	offsiteRecord(t, d, owner, "home-luna", "keys", offsiteProtA+".1."+offsiteUserA, []byte("key a"))
	offsiteRecord(t, d, owner, "home-luna", "keys", offsiteProtB+".1."+offsiteUserB, []byte("key b"))
	offsiteRecord(t, d, owner, "home-luna", "snapshots", "snap-a.json", snapshotJSON(offsiteProtA, hexPack('c')))
	offsiteRecord(t, d, owner, "home-luna", "snapshots", "snap-b.json", snapshotJSON(offsiteProtB, hexPack('e')))
	offsitePack(t, d, owner, "home-luna", hexPack('c'), "tagA", []byte("tree a"))
	offsitePack(t, d, owner, "home-luna", hexPack('d'), "tagA", []byte("data a"))
	offsitePack(t, d, owner, "home-luna", hexPack('e'), "tagB", []byte("tree b"))

	h := ShareLinkHandler{Deps: d}
	_, tok := createShare(t, d, owner, shareBody())
	recordNamesFor := func() []string {
		rec := httptest.NewRecorder()
		h.Records(rec, shareReq("", http.MethodGet, "/x", "", map[string]string{"kind": "snapshots"}, tok))
		if rec.Code != http.StatusOK {
			t.Fatalf("records status %d: %s", rec.Code, rec.Body.String())
		}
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
	packStatus := func(packID string) (int, string) {
		rec := httptest.NewRecorder()
		h.Pack(rec, shareReq("", http.MethodGet, "/x", "", map[string]string{"id": packID}, tok))
		return rec.Code, rec.Body.String()
	}

	names := recordNamesFor()
	if len(names) != 2 || names[0] != "snap-a.json" || names[1] != "snap-b.json" {
		t.Fatalf("link records %v, want both snapshots", names)
	}
	if code, body := packStatus(hexPack('c')); code != http.StatusOK || body != "tree a" {
		t.Fatalf("tree pack A: status %d body %q", code, body)
	}
	if code, body := packStatus(hexPack('e')); code != http.StatusOK || body != "tree b" {
		t.Fatalf("tree pack B: status %d body %q", code, body)
	}
}

func TestShareCreateRejectsBadLuna(t *testing.T) {
	d, owner := shareFixture(t)
	h := ShareLinkHandler{Deps: d}
	cases := map[string]string{
		"empty luna":   `{"luna_id":""}`,
		"bad luna":     `{"luna_id":"Bad_ID!"}`,
		"unknown luna": `{"luna_id":"other-luna"}`,
		"not json":     `{"luna_id":`,
	}
	for name, body := range cases {
		rec := httptest.NewRecorder()
		h.Create(rec, shareReq(owner, http.MethodPost, "/x", body, nil, ""))
		if rec.Code < http.StatusBadRequest || rec.Code >= http.StatusInternalServerError {
			t.Errorf("%s: status %d, want a 4xx", name, rec.Code)
		}
	}

	rec := httptest.NewRecorder()
	h.Create(rec, shareReq(owner, http.MethodPost, "/x", shareBody(), nil, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("valid body status %d", rec.Code)
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"token"`)) {
		t.Fatalf("valid body answer %s", rec.Body.String())
	}
}

// cutOffWriter accepts limit bytes and then fails, like a client that went away mid-download.
type cutOffWriter struct {
	header       http.Header
	limit, wrote int
}

func (w *cutOffWriter) Header() http.Header { return w.header }
func (w *cutOffWriter) WriteHeader(int)     {}
func (w *cutOffWriter) Write(p []byte) (int, error) {
	room := w.limit - w.wrote
	if len(p) <= room {
		w.wrote += len(p)
		return len(p), nil
	}
	w.wrote += room
	return room, errors.New("client went away")
}

func TestShareEgressRecordedAndCapped(t *testing.T) {
	d, owner := shareFixture(t)
	offsiteRecord(t, d, owner, "home-luna", "keys", offsiteProtA+".1."+offsiteUserA, []byte("key a"))
	offsiteRecord(t, d, owner, "home-luna", "snapshots", "snap-a.json", snapshotJSON(offsiteProtA, hexPack('c')))
	offsitePack(t, d, owner, "home-luna", hexPack('c'), "tagA", []byte("tree a"))
	id, token := createShare(t, d, owner, shareBody())
	h := ShareLinkHandler{Deps: d}
	packGet := func() *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.Pack(rec, shareReq("", http.MethodGet, "/x", "", map[string]string{"id": hexPack('c')}, token))
		return rec
	}

	if rec := packGet(); rec.Code != http.StatusOK || rec.Body.String() != "tree a" {
		t.Fatalf("pack status %d body %q", rec.Code, rec.Body.String())
	}
	var used int64
	if err := d.DB.QueryRow(`SELECT egress_bytes FROM share_links WHERE id = ?`, id).Scan(&used); err != nil {
		t.Fatal(err)
	}
	if used != 6 {
		t.Fatalf("egress_bytes %d, want 6", used)
	}

	limit, err := shareEgressCap(d, owner, "home-luna")
	if err != nil {
		t.Fatal(err)
	}
	if limit != 18 {
		t.Fatalf("cap %d, want 3 x 6 = 18", limit)
	}
	if _, err := d.DB.Exec(`UPDATE share_links SET egress_bytes = ? WHERE id = ?`, limit, id); err != nil {
		t.Fatal(err)
	}
	if rec := packGet(); rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), shareEgressMessage) {
		t.Fatalf("over cap: status %d body %q", rec.Code, rec.Body.String())
	}
}

func TestShareEgressFallbackCapWithoutStoredPacks(t *testing.T) {
	d, owner := shareFixture(t) // home-luna has no packs, so the 2 TB fallback applies
	id, token := createShare(t, d, owner, shareBody())
	limit, err := shareEgressCap(d, owner, "home-luna")
	if err != nil {
		t.Fatal(err)
	}
	if limit != shareEgressFallbackCap {
		t.Fatalf("cap %d, want fallback %d", limit, shareEgressFallbackCap)
	}
	h := ShareLinkHandler{Deps: d}
	packGet := func() *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.Pack(rec, shareReq("", http.MethodGet, "/x", "", map[string]string{"id": hexPack('c')}, token))
		return rec
	}
	if _, err := d.DB.Exec(`UPDATE share_links SET egress_bytes = ? WHERE id = ?`, shareEgressFallbackCap-1, id); err != nil {
		t.Fatal(err)
	}
	if rec := packGet(); rec.Code == http.StatusTooManyRequests {
		t.Fatal("just under the fallback cap should not be refused")
	}
	if _, err := d.DB.Exec(`UPDATE share_links SET egress_bytes = ? WHERE id = ?`, shareEgressFallbackCap, id); err != nil {
		t.Fatal(err)
	}
	if rec := packGet(); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("at the fallback cap: status %d, want 429", rec.Code)
	}
}

func TestShareEgressRecordedWhenClientStopsEarly(t *testing.T) {
	d, owner := shareFixture(t)
	offsiteRecord(t, d, owner, "home-luna", "keys", offsiteProtA+".1."+offsiteUserA, []byte("key a"))
	offsiteRecord(t, d, owner, "home-luna", "snapshots", "snap-a.json", snapshotJSON(offsiteProtA, hexPack('c')))
	offsitePack(t, d, owner, "home-luna", hexPack('c'), "tagA", []byte("tree a"))
	id, token := createShare(t, d, owner, shareBody())

	w := &cutOffWriter{header: http.Header{}, limit: 3}
	ShareLinkHandler{Deps: d}.Pack(w, shareReq("", http.MethodGet, "/x", "", map[string]string{"id": hexPack('c')}, token))
	if w.wrote != 3 {
		t.Fatalf("wrote %d bytes, want 3", w.wrote)
	}
	var used int64
	if err := d.DB.QueryRow(`SELECT egress_bytes FROM share_links WHERE id = ?`, id).Scan(&used); err != nil {
		t.Fatal(err)
	}
	if used != 3 {
		t.Fatalf("link egress %d, want the 3 bytes that were written", used)
	}
	var billed int64
	entryID, entryErr := entryIDForLunaIdentity(d.DB, owner, "home-luna")
	if entryErr != nil {
		t.Fatal(entryErr)
	}
	if err := d.DB.QueryRow(`SELECT COALESCE(SUM(egress_bytes), 0) FROM billing_period_egress WHERE entry_id = ?`, entryID).Scan(&billed); err != nil {
		t.Fatal(err)
	}
	if billed != 3 {
		t.Fatalf("billed egress %d, want 3", billed)
	}
}

func TestInfoIgnoresDeviceOfAnotherAccount(t *testing.T) {
	d, owner := shareFixture(t)
	other := offsiteAccount(t, d, "elsewhere@example.com")
	foreignDev, _ := mintDevice(t, d, "official")
	if _, err := d.DB.Exec(`UPDATE devices SET account_id = ?, name = 'Their drive' WHERE id = ?`, other, foreignDev); err != nil {
		t.Fatal(err)
	}
	if _, err := d.DB.Exec(`UPDATE luna_ids SET device_id = ? WHERE account_id = ? AND luna_id = 'home-luna'`, foreignDev, owner); err != nil {
		t.Fatal(err)
	}
	_, token := createShare(t, d, owner, shareBody())
	rec := fetchShareInfo(d, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got struct {
		LunaName string `json:"luna_name"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.LunaName != "" {
		t.Fatalf("luna_name %q leaked from another account's device", got.LunaName)
	}
}

func TestShareLinkPrivateItems(t *testing.T) {
	d, acct, lunaPriv, authPub, authPriv := privFixture(t)
	privWriteScope(t, d, acct, "main", privNsA, authPub, lunaPriv)
	privWriteScope(t, d, acct, "other", privNsB, authPub, lunaPriv)
	offsiteRecord(t, d, acct, privTestLuna, "psnapshots", "main.0123", []byte("a"))
	offsiteRecord(t, d, acct, privTestLuna, "psnapshots", "other.0123", []byte("b"))
	offsitePack(t, d, acct, privTestLuna, hexPack('f'), "main", []byte("private pack"))
	linkID, tok := createShare(t, d, acct, `{"luna_id":"`+privTestLuna+`"}`)
	h := ShareLinkHandler{Deps: d}
	records := func(kind string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.Records(rec, shareReq("", http.MethodGet, "/x?namespace="+privNsA, "", map[string]string{"kind": kind}, tok))
		return rec
	}

	rec := records("pscopes")
	if rec.Code != http.StatusOK {
		t.Fatalf("pscopes status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 1 || names[0] != "main" {
		t.Fatalf("pscopes = %v; want [main]", names)
	}
	if rec := records("psnapshots"); rec.Code != http.StatusForbidden {
		t.Fatalf("psnapshots without session status %d; want 403", rec.Code)
	}

	s := readScope{AccountID: acct, LunaID: privTestLuna}
	now := time.Now()
	ch, err := newPrivateChallenge(d, s, linkID, now)
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := openPrivateSession(d, s, linkID, "main", ch, privSign(t, authPriv, "main", ch), now)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	packReq := func(privTok string) *httptest.ResponseRecorder {
		req := shareReq("", http.MethodGet, "/x", "", map[string]string{"id": hexPack('f')}, tok)
		if privTok != "" {
			req.Header.Set(privateTokenHeader, privTok)
		}
		rec := httptest.NewRecorder()
		h.Pack(rec, req)
		return rec
	}
	if rec := packReq(""); rec.Code != http.StatusNotFound {
		t.Fatalf("private pack without session status %d; want 404", rec.Code)
	}
	if rec := packReq(token); rec.Code != http.StatusOK || rec.Body.String() != "private pack" {
		t.Fatalf("private pack with session status %d body %q", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	req := shareReq("", http.MethodGet, "/x", "", map[string]string{"kind": "psnapshots"}, tok)
	req.Header.Set(privateTokenHeader, token)
	h.Records(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("psnapshots with session status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 1 || names[0] != "main.0123" {
		t.Fatalf("psnapshots = %v; want [main.0123]", names)
	}
}

// TestShareOpenThroughRoute runs a share link through the HTTP routes: challenge, sign, open,
// then read the private snapshots with both the share token and the private session header.
func TestShareOpenThroughRoute(t *testing.T) {
	d, acct, lunaPriv, authPub, authPriv := privFixture(t)
	privWriteScope(t, d, acct, "main", "user_a", authPub, lunaPriv)
	offsiteRecord(t, d, acct, privTestLuna, "psnapshots", "main.0123", []byte("a"))
	_, tok := createShare(t, d, acct, `{"luna_id":"`+privTestLuna+`"}`)

	ph := PrivateHandler{Deps: d}
	sh := ShareLinkHandler{Deps: d}
	r := chi.NewRouter()
	r.Post("/api/v1/share/private/challenge", ph.ShareChallenge)
	r.Post("/api/v1/share/private/open", ph.ShareOpen)
	r.Get("/api/v1/share/records/{kind}", sh.Records)
	do := func(method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set(shareTokenHeader, tok)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	rec := do(http.MethodPost, "/api/v1/share/private/challenge", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("challenge status %d: %s", rec.Code, rec.Body.String())
	}
	var ch struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ch); err != nil || ch.Challenge == "" {
		t.Fatalf("challenge body %q: %v", rec.Body.String(), err)
	}

	openBody := `{"scope":"main","challenge":"` + ch.Challenge + `","signature":"` + privSign(t, authPriv, "main", ch.Challenge) + `"}`
	rec = do(http.MethodPost, "/api/v1/share/private/open", openBody, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("open status %d: %s", rec.Code, rec.Body.String())
	}
	var opened struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &opened); err != nil || opened.Token == "" {
		t.Fatalf("open body %q: %v", rec.Body.String(), err)
	}

	rec = do(http.MethodGet, "/api/v1/share/records/psnapshots", "", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("psnapshots without private header status %d; want 403", rec.Code)
	}
	rec = do(http.MethodGet, "/api/v1/share/records/psnapshots", "", map[string]string{privateTokenHeader: opened.Token})
	if rec.Code != http.StatusOK {
		t.Fatalf("psnapshots with private header status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 1 || names[0] != "main.0123" {
		t.Fatalf("psnapshots through route = %v; want [main.0123]", names)
	}

	// A replayed challenge is refused: it is single use.
	rec = do(http.MethodPost, "/api/v1/share/private/open", openBody, nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("replayed open status %d; want 403", rec.Code)
	}
}

// TestShareLinkSeesOnlyThePhrasesPrivateScope checks that a link's namespace query
// returns only that phrase's private scope, not every private scope on the Luna.
func TestShareLinkSeesOnlyThePhrasesPrivateScope(t *testing.T) {
	d, acct, lunaPriv, authPub, _ := privFixture(t)
	privWriteScope(t, d, acct, "main", privNsA, authPub, lunaPriv)
	privWriteScope(t, d, acct, "other", privNsB, authPub, lunaPriv)
	_, tok := createShare(t, d, acct, `{"luna_id":"`+privTestLuna+`"}`)

	rec := httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Records(rec, shareReq("", http.MethodGet, "/x?namespace="+privNsA, "", map[string]string{"kind": "pscopes"}, tok))
	if rec.Code != http.StatusOK {
		t.Fatalf("pscopes status %d: %s", rec.Code, rec.Body.String())
	}
	if names := listedNames(t, rec); len(names) != 1 || names[0] != "main" {
		t.Fatalf("pscopes = %v; want [main]", names)
	}
}

// TestSharedPacksUnchanged checks that an ordinary (not private) pack still serves without a session token,
// both on the account route and through a share link.
func TestSharedPacksUnchanged(t *testing.T) {
	d, acct, _, _, _ := privFixture(t)
	data := []byte("shared pack")
	offsitePack(t, d, acct, privTestLuna, hexPack('f'), "shared", data)
	offsiteRecord(t, d, acct, privTestLuna, "snapshots", "snap-shared.json", snapshotJSON(offsiteProtA, hexPack('f')))

	rec := httptest.NewRecorder()
	OffsiteReadHandler{Deps: d}.GetPack(rec, offsiteReq(acct, http.MethodGet, "/x", map[string]string{"lunaID": privTestLuna, "id": hexPack('f')}))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), data) {
		t.Fatalf("account route pack: status %d body %q", rec.Code, rec.Body.String())
	}

	_, tok := createShare(t, d, acct, `{"luna_id":"`+privTestLuna+`"}`)
	rec = httptest.NewRecorder()
	ShareLinkHandler{Deps: d}.Pack(rec, shareReq("", http.MethodGet, "/x", "", map[string]string{"id": hexPack('f')}, tok))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), data) {
		t.Fatalf("share link pack without session: status %d body %q", rec.Code, rec.Body.String())
	}
}

// TestRevokeUserShareLinksTurnsOffTheLunaLink checks that the device route turns off the
// Luna's live link at or before the cutoff, leaves other Lunas and later links alone, and
// answers the same way when called again.
func TestRevokeUserShareLinksTurnsOffTheLunaLink(t *testing.T) {
	h, d, tok := storageFixture(t, "revoke", 0)
	acct := fixtureAccountID(t, d, "revoke")
	if _, err := d.DB.Exec(`INSERT INTO luna_ids (account_id, luna_id, device_id, signing_public, purge_after, created_at)
VALUES (?, 'luna1', 'dev_revoke', '', 0, ?)`, acct, time.Now().Unix()); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	insert := func(id, accountID, lunaID string, created int64) {
		t.Helper()
		if _, err := d.DB.Exec(`INSERT INTO share_links (id, account_id, luna_id, token_hash, created_at, expires_at)
VALUES (?, ?, ?, ?, ?, ?)`, id, accountID, lunaID, "hash-"+id, created, now+3600); err != nil {
			t.Fatal(err)
		}
	}
	insert("target", acct, "luna1", now-10)
	insert("other-luna", acct, "luna2", now-10)
	insert("other-account", "someone-else", "luna1", now-10)

	revoked := func(id string) bool {
		t.Helper()
		var at int64
		if err := d.DB.QueryRow(`SELECT revoked_at FROM share_links WHERE id = ?`, id).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at > 0
	}
	// A link created after the revocation cutoff is left on.
	early := []byte(`{"user_id":"` + offsiteUserA + `","before":` + strconv.FormatInt(now-100, 10) + `}`)
	rec := storageDo(t, h, http.MethodPost, "/share-links/revoke-user", tok, "luna1", early, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("early revoke status %d: %s", rec.Code, rec.Body.String())
	}
	if revoked("target") {
		t.Fatal("a link created after the cutoff was turned off")
	}

	body := []byte(`{"user_id":"` + offsiteUserA + `","before":` + strconv.FormatInt(now, 10) + `}`)
	for i := 0; i < 2; i++ {
		rec := storageDo(t, h, http.MethodPost, "/share-links/revoke-user", tok, "luna1", body, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("revoke call %d status %d: %s", i+1, rec.Code, rec.Body.String())
		}
	}
	if !revoked("target") {
		t.Fatal("the Luna's live link was not turned off")
	}
	for _, id := range []string{"other-luna", "other-account"} {
		if revoked(id) {
			t.Fatalf("link %s was turned off but should have stayed on", id)
		}
	}
	bad := storageDo(t, h, http.MethodPost, "/share-links/revoke-user", tok, "luna1", []byte(`{"user_id":"Not-A-Part"}`), nil)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("malformed user id status %d, want 400", bad.Code)
	}
}
