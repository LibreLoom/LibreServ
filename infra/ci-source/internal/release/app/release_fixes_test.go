package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ciconfig "gt.plainskill.net/LibreLoom/LibreServ/ci/internal/config"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/engine"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/publish"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/secrets"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/version"
)

func TestDefaultClientsSplitAPIAndTransfer(t *testing.T) {
	a, err := New(Config{Repo: t.TempDir(), CacheDir: t.TempDir(), NoKeyring: true})
	must(t, err)
	if a.cfg.HTTP.Timeout == 0 || a.cfg.HTTP.Timeout > 2*60*1e9 {
		t.Fatalf("API client timeout %s should be short", a.cfg.HTTP.Timeout)
	}
	if a.cfg.Transfer == nil || a.cfg.Transfer.Timeout != 0 {
		t.Fatalf("transfer client must have no overall timeout: %+v", a.cfg.Transfer)
	}
	reg, forge := a.registry(&secrets.ForgejoCreds{Token: "x"})
	if reg.HTTP != a.cfg.Transfer || forge.HTTP != a.cfg.HTTP {
		t.Fatal("registry must use the transfer client and Forgejo the API client")
	}
}

func lookupApp(t *testing.T, h http.Handler, withKey bool) (*App, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	repo := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(repo, "keys"), 0o755))
	if withKey {
		_, pub, err := feed.GeneratePQKey()
		must(t, err)
		pb, _ := json.Marshal(feed.PQPublicKeyFile{Version: 1, Keys: []feed.PQPublicKey{pub}})
		must(t, os.WriteFile(filepath.Join(repo, "keys", PublicKeyFile("luna")), pb, 0o644))
	}
	a, err := New(Config{Repo: repo, CacheDir: t.TempDir(), ForgejoURL: srv.URL, NoKeyring: true})
	must(t, err)
	return a, srv
}

func TestFeedLookupOnly404MeansNothingReleased(t *testing.T) {
	var hits atomic.Int32
	a, _ := lookupApp(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.NotFound(w, r)
	}), true)
	lk := a.newLookup("luna")
	feeds, err := lk.load(t.Context())
	if err != nil || len(feeds) != 0 {
		t.Fatalf("404 must mean no earlier release: %v %v", feeds, err)
	}
	if _, ok := lk.released(t.Context())("os"); ok {
		t.Fatal("found a release in an empty feed")
	}
	lk.load(t.Context())
	if hits.Load() != 2 { // stable + beta, once
		t.Fatalf("feeds fetched %d times, want 2 (one shared lookup)", hits.Load())
	}
}

// A transient stall on the git host (a busy Forgejo, a bad minute on the link)
// must not read as "the feed did not load" and kill a cut: the same request is
// repeated, and the cut only fails when the last attempt does.
func TestFeedLookupRetriesATransientFailure(t *testing.T) {
	var hits atomic.Int32
	a, _ := lookupApp(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) <= 2 {
			http.Error(w, "busy", http.StatusServiceUnavailable)
			return
		}
		http.NotFound(w, r)
	}), true)
	feeds, err := a.newLookup("luna").load(t.Context())
	if err != nil || len(feeds) != 0 {
		t.Fatalf("a 503 that clears must not fail the lookup: feeds=%v err=%v", feeds, err)
	}
	if n := hits.Load(); n != 4 { // 2 retried 503s, then stable + beta
		t.Fatalf("feeds fetched %d times, want 4 (two retries then both feeds)", n)
	}
}

func TestFeedLookupFailuresAreErrors(t *testing.T) {
	for name, h := range map[string]http.HandlerFunc{
		"server error": func(w http.ResponseWriter, r *http.Request) { http.Error(w, "boom", 502) },
		"bad signature": func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".minisig") {
				w.Write([]byte("untrusted comment: x\nRWQ\n"))
				return
			}
			w.Write([]byte(`{"format":1}`))
		},
		"unsigned": func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".minisig") {
				http.NotFound(w, r)
				return
			}
			w.Write([]byte(`{"format":1}`))
		},
	} {
		t.Run(name, func(t *testing.T) {
			a, _ := lookupApp(t, h, true)
			lk := a.newLookup("luna")
			if _, err := lk.load(t.Context()); err == nil || !strings.Contains(err.Error(), "cannot check what luna already released") {
				t.Fatalf("want a clear error, got %v", err)
			}
			if _, ok := lk.released(t.Context())("os"); ok {
				t.Fatal("reported a release despite the error")
			}
		})
	}
	t.Run("missing key", func(t *testing.T) {
		a, _ := lookupApp(t, http.NotFoundHandler(), false)
		if _, err := a.newLookup("luna").load(t.Context()); err == nil {
			t.Fatal("missing public key accepted")
		}
	})
	t.Run("unreachable", func(t *testing.T) {
		a, srv := lookupApp(t, http.NotFoundHandler(), true)
		srv.Close()
		if _, err := a.newLookup("luna").load(t.Context()); err == nil {
			t.Fatal("unreachable forge accepted")
		}
	})
}

func failingFeeds(status int) http.RoundTripper {
	return roundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: status, Body: http.NoBody, Header: http.Header{}, Request: r}, nil
	})
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCutStopsWhenFeedsCannotBeRead(t *testing.T) {
	w := newWorld(t)
	w.app.cfg.HTTP = &http.Client{Transport: failingFeeds(503)}
	before := git(t, w.origin, "rev-parse", "main")
	_, err := w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable"})
	var pe *PreflightError
	if !errors.As(err, &pe) || !strings.Contains(err.Error(), "cannot check what fake already released") {
		t.Fatalf("want a preflight error about the feeds, got %v", err)
	}
	if git(t, w.origin, "rev-parse", "main") != before {
		t.Fatal("a bump was pushed although the feeds could not be read")
	}
	// the build step shares the same lookup and refuses before building anything
	build := w.app.cutBuild(CutRequest{Unit: "fake", Channel: "stable"}, "0.3.1", w.app.newLookup("fake"))
	if _, err := build(t.Context(), publish.Source{Repo: w.repo, SHA: "deadbeef"}); err == nil || !strings.Contains(err.Error(), "cannot check what fake already released") {
		t.Fatalf("build: %v", err)
	}
}

func TestDryCutKeepsRealOutputAndRefusesResume(t *testing.T) {
	w := newWorld(t)
	real := filepath.Join(w.app.cfg.CacheDir, "cut-dist", "fake", "0.3.1")
	must(t, os.MkdirAll(real, 0o755))
	marker := filepath.Join(real, "precious.bin")
	must(t, os.WriteFile(marker, []byte("x"), 0o644))
	res, err := w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable", Dry: true})
	must(t, err)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("a dry run wiped a real cut's output: %v", err)
	}
	if !strings.Contains(res.OutDir, filepath.Join("cut-dist", "dry")) {
		t.Fatalf("dry output at %s", res.OutDir)
	}
	_, err = w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable", Dry: true, Resume: true})
	if err == nil || !strings.Contains(err.Error(), "dry run cannot be resumed") {
		t.Fatalf("dry+resume: %v", err)
	}
	if rep := w.app.Preflight(t.Context(), CutRequest{Unit: "fake", Channel: "stable", Dry: true, Resume: true}); rep.OK() {
		t.Fatal("preflight accepts dry+resume")
	}
}

func TestPreflightChecksLiveFeeds(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	_, err := w.app.Cut(ctx, CutRequest{Unit: "fake", Channel: "stable"}) // feeds now at 0.3.1
	must(t, err)
	git(t, w.repo, "pull", "-q", "origin", "main")
	feedsCheck := func(req CutRequest) Check {
		for _, c := range w.app.Preflight(ctx, req).Checks {
			if c.Name == "feeds" {
				return c
			}
		}
		t.Fatal("no feeds check")
		return Check{}
	}
	// the same version again: published already
	if c := feedsCheck(CutRequest{Unit: "fake", Channel: "stable", Version: "0.3.1"}); c.State != CheckFail || !strings.Contains(c.Detail, "already at 0.3.1") {
		t.Fatalf("same version: %+v", c)
	}
	// a clock behind the last published
	w.app.cfg.Now = func() time.Time { return time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC) }
	if c := feedsCheck(CutRequest{Unit: "fake", Channel: "stable"}); c.State != CheckFail || !strings.Contains(c.Detail, "clock") {
		t.Fatalf("clock: %+v", c)
	}
	w.app.cfg.Now = func() time.Time { return time.Date(2026, 10, 13, 0, 0, 0, 0, time.UTC) }
	if c := feedsCheck(CutRequest{Unit: "fake", Channel: "stable"}); c.State != CheckOK {
		t.Fatalf("ok case: %+v", c)
	}
}

func TestEventsAreRedacted(t *testing.T) {
	var got []Event
	a, err := New(Config{Repo: t.TempDir(), CacheDir: t.TempDir(), NoKeyring: true, OnEvent: func(ev Event) { got = append(got, ev) }})
	must(t, err)
	a.Engine().Redactor.Add("s3cr3t-token-value")
	a.emit.emit(Event{Kind: EventCut, Step: "upload", Phase: PhaseFailed, Err: errors.New("PUT failed: token s3cr3t-token-value rejected")})
	a.emit.emit(Event{Kind: EventBuild, Build: engine.Event{Err: errors.New("boom s3cr3t-token-value")}})
	a.emit.note("luna", "using s3cr3t-token-value")
	if len(got) != 3 {
		t.Fatalf("%d events", len(got))
	}
	for _, text := range []string{got[0].Err.Error(), got[1].Build.Err.Error(), got[2].Message} {
		if strings.Contains(text, "s3cr3t") {
			t.Fatalf("secret leaked in %q", text)
		}
	}
	if !strings.Contains(got[0].Err.Error(), "PUT failed") {
		t.Fatalf("message lost: %v", got[0].Err)
	}
}

func TestResumeFindsThePushedBumpWithoutState(t *testing.T) {
	w := newWorld(t)
	// the tool died right after pushing the release commit: no state saved
	g := publish.Git{Dir: w.repo}
	_, err := g.Bump(t.Context(), "origin", "main", publish.BumpSubject("fake", "0.3.1"), true, func(dir string) ([]string, error) {
		return []string{"fake/VERSION"}, os.WriteFile(filepath.Join(dir, "fake", "VERSION"), []byte("0.3.1\n"), 0o644)
	})
	must(t, err)
	git(t, w.repo, "reset", "-q", "--hard", "HEAD~1") // the checkout is behind, like a second machine
	_, next, err := w.app.CutVersion(CutRequest{Unit: "fake", Channel: "stable", Resume: true})
	must(t, err)
	if next.String() != "0.3.1" {
		t.Fatalf("resume version %s", next)
	}
	res, err := w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable", Resume: true})
	must(t, err)
	if res.Version != "0.3.1" || git(t, w.forgejo, "tag", "--list") != "fake/v0.3.1" {
		t.Fatalf("resume result %+v", res)
	}
	// once tagged it is finished: nothing to resume any more
	if _, _, err := w.app.CutVersion(CutRequest{Unit: "fake", Channel: "stable", Resume: true}); err == nil || !strings.Contains(err.Error(), "no unfinished cut") {
		t.Fatalf("finished cut still resumable: %v", err)
	}
}

func TestUnfinishedIsNewestFirstAndSkipsFinished(t *testing.T) {
	w := newWorld(t)
	dir := w.app.stateDir()
	must(t, os.MkdirAll(dir, 0o755))
	put := func(name, ver, updated string, done bool) {
		d := map[string]bool{}
		if done {
			for _, s := range publish.Steps {
				d[s] = true
			}
		}
		b, _ := json.Marshal(publish.State{Unit: "fake", Version: ver, Updated: updated, Done: d})
		must(t, os.WriteFile(filepath.Join(dir, name), b, 0o644))
	}
	put("fake@0.3.1@aaaaaaaaaaaa.json", "0.3.1", "2026-10-01T00:00:00Z", false)
	put("fake@0.3.2@bbbbbbbbbbbb.json", "0.3.2", "2026-10-03T00:00:00Z", false)
	put("fake@0.3.3@cccccccccccc.json", "0.3.3", "2026-10-02T00:00:00Z", false)
	put("fake@0.3.0@dddddddddddd.done.json", "0.3.0", "2026-10-04T00:00:00Z", false)
	un, err := w.app.Unfinished("fake")
	must(t, err)
	var got []string
	for _, st := range un {
		got = append(got, st.Version)
	}
	if strings.Join(got, ",") != "0.3.2,0.3.3,0.3.1" {
		t.Fatalf("order %v", got)
	}
}

func TestCutRunsTheTestGateFirstAndStopsOnFailure(t *testing.T) {
	w := newWorld(t)
	before := git(t, w.origin, "rev-parse", "main")
	// Give the fake build fixture a real cut class for this gate test.
	w.app.cfg.VersionFiles["sol"] = "fake/VERSION"
	w.app.cfg.Units = func() []string { return []string{"fake", "sol"} }
	fixtureParts := w.app.cfg.Parts
	w.app.cfg.Parts = func(unit string) []engine.Part {
		if unit == "sol" {
			unit = "fake"
		}
		return fixtureParts(unit)
	}
	var got []string
	w.app.cfg.TestGate = func(_ context.Context, profiles []string, log func(string)) error {
		got = profiles
		log("✗ Something (1s)")
		return errors.New("profile failed")
	}
	_, err := w.app.Cut(t.Context(), CutRequest{Unit: "sol", Channel: "stable"})
	if err == nil || !strings.Contains(err.Error(), "tests failed, nothing was released") {
		t.Fatalf("want a test failure, got %v", err)
	}
	// The failure must be readable afterwards: the gate's output and the
	// error are in the per-cut log, and the error names that file.
	entries, readErr := os.ReadDir(filepath.Join(w.app.cfg.CacheDir, "logs"))
	if readErr != nil || len(entries) != 1 {
		t.Fatalf("cut log files = %v, %v", entries, readErr)
	}
	logPath := filepath.Join(w.app.cfg.CacheDir, "logs", entries[0].Name())
	if !strings.Contains(err.Error(), logPath) {
		t.Fatalf("error %q does not name the cut log %s", err, logPath)
	}
	logBody, readErr := os.ReadFile(logPath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	for _, want := range []string{"Something (1s)", "tests failed, nothing was released", "FAILED after"} {
		if !strings.Contains(string(logBody), want) {
			t.Errorf("cut log %s does not contain %q:\n%s", logPath, want, logBody)
		}
	}
	if git(t, w.origin, "rev-parse", "main") != before {
		t.Fatal("a bump was pushed although the tests failed")
	}
	if len(got) != 1 || got[0] != "cut-sol" {
		t.Fatalf("profiles = %v", got)
	}

	// --skip-tests and --resume do not run the gate.
	ran := false
	w.app.cfg.TestGate = func(context.Context, []string, func(string)) error { ran = true; return nil }
	if _, err := w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable", Dry: true, SkipTests: true}); err != nil {
		t.Fatal(err)
	}
	if ran {
		t.Fatal("SkipTests still ran the gate")
	}
}

func TestTestProfiles(t *testing.T) {
	for _, unit := range version.UnitNames() {
		if got := TestProfiles(unit); len(got) != 1 || got[0] != "cut-"+unit {
			t.Errorf("%s: %v", unit, got)
		} else if ciconfig.GetProfile(got[0]) == nil {
			t.Errorf("%s selects an unregistered profile %s", unit, got[0])
		}
	}
	for _, unit := range []string{"", "fake", "all"} {
		if got := TestProfiles(unit); len(got) != 0 {
			t.Errorf("unknown unit %q got gate %v", unit, got)
		}
	}
}

func TestCutWithoutScopedProfileStopsBeforeGateOrPush(t *testing.T) {
	w := newWorld(t)
	before := git(t, w.origin, "rev-parse", "main")
	ran := false
	w.app.cfg.TestGate = func(context.Context, []string, func(string)) error { ran = true; return nil }
	_, err := w.app.Cut(t.Context(), CutRequest{Unit: "fake", Channel: "stable"})
	if err == nil || !strings.Contains(err.Error(), "no cut test profile") {
		t.Fatalf("got %v", err)
	}
	if ran || git(t, w.origin, "rev-parse", "main") != before {
		t.Fatal("unscoped cut ran the gate or pushed")
	}
}
