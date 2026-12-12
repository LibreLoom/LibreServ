package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/engine"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/publish"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/secrets"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/version"
)

// CutRequest is one `cut`.
type CutRequest struct {
	Unit    string
	Channel string // publish.Stable or publish.Beta
	// Bump is patch, minor, major or beta. Empty: beta for the beta channel,
	// patch for stable. Ignored when Version is set or a cut is resumed.
	Bump string
	// Version is an explicit version.
	Version string
	// Notes are the release notes (empty: a draft from commit subjects).
	Notes string
	// Resume continues an unfinished cut of this unit.
	Resume bool
	// Dry does everything locally and skips every network write.
	Dry bool
	// Rebuild builds luna's os image and installer even when nothing they are
	// made from changed since the last release.
	Rebuild         bool
	Jobs, HeavyJobs int
	// SkipTests skips the test gate (see Config.TestGate).
	SkipTests bool
}

// TestProfiles returns the gate for exactly one release unit. The profile
// includes product checks and cheap release-tool tests; packaging checks run
// on the real release artifacts instead of a throwaway preflight build.
func TestProfiles(unit string) []string {
	switch unit {
	case "sol", "sol-connect", "luna-connect", "luna", "luna-desktop", "luna-android":
		return []string{"cut-" + unit}
	default:
		return nil
	}
}

// Check is one preflight line.
type Check struct {
	Name   string `json:"name"`
	State  string `json:"state"` // ok, warn, fail
	Detail string `json:"detail"`
}

// Check states.
const (
	CheckOK   = "ok"
	CheckWarn = "warn"
	CheckFail = "fail"
)

// PreflightReport is everything checked before a cut starts.
type PreflightReport struct {
	Unit    string `json:"unit"`
	Channel string `json:"channel"`
	// Current is the unit's VERSION now; Version is what this cut produces.
	Current string  `json:"current"`
	Version string  `json:"version"`
	Checks  []Check `json:"checks"`
	// Secrets are the proven statuses the cut needs, for the fix-it screen.
	Secrets []secrets.Status `json:"secrets,omitempty"`
}

// OK reports whether no check failed.
func (r *PreflightReport) OK() bool {
	for _, c := range r.Checks {
		if c.State == CheckFail {
			return false
		}
	}
	return true
}

// PreflightError is returned by Cut when preflight fails.
type PreflightError struct{ Report *PreflightReport }

func (e *PreflightError) Error() string {
	var bad []string
	for _, c := range e.Report.Checks {
		if c.State == CheckFail {
			bad = append(bad, c.Name+": "+c.Detail)
		}
	}
	return "preflight failed: " + strings.Join(bad, "; ")
}

// CutResult is a finished cut.
type CutResult struct {
	Unit    string `json:"unit"`
	Version string `json:"version"`
	Channel string `json:"channel"`
	Dry     bool   `json:"dry_run"`
	SHA     string `json:"sha"`
	FeedSHA string `json:"feed_sha"`
	Tag     string `json:"tag"`
	// Files are the registry URLs, FeedURLs the feeds written, and OutDir the
	// local build output.
	Files    []string `json:"files"`
	FeedURLs []string `json:"feeds"`
	OutDir   string   `json:"out_dir"`
	// LogPath is the full cut log, outside the checkout.
	LogPath string `json:"log,omitempty"`
}

var errDryResume = errors.New("a dry run cannot be resumed: it keeps no saved state; turn the dry run off to resume a real cut")

func validChannel(ch string) bool { return ch == publish.Stable || ch == publish.Beta }

// currentVersion reads the unit's VERSION from the working tree.
func (a *App) currentVersion(unit string) (version.Version, error) {
	rel, ok := a.cfg.VersionFiles[unit]
	if !ok {
		return version.Version{}, fmt.Errorf("unit %q has no VERSION file", unit)
	}
	return version.ReadFile(filepath.Join(a.cfg.Repo, rel))
}

func (a *App) stateDir() string {
	if a.cfg.StateDir != "" {
		return a.cfg.StateDir
	}
	d, _ := publish.DefaultStateDir()
	return d
}

// Unfinished returns saved cuts of unit that did not finish, newest first.
func (a *App) Unfinished(unit string) ([]publish.State, error) {
	m, err := filepath.Glob(filepath.Join(a.stateDir(), unit+"@*.json"))
	if err != nil {
		return nil, err
	}
	var out []publish.State
	for _, p := range m {
		if publish.StateFinished(p) {
			continue
		}
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var st publish.State
		if json.Unmarshal(b, &st) != nil || st.Unit != unit {
			continue
		}
		done := true
		for _, s := range publish.Steps {
			done = done && st.Done[s]
		}
		if !done {
			out = append(out, st)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out, nil
}

// CutVersion works out the version a request produces and checks it against
// the channel. For a resume without an explicit version it is the version of
// the unfinished cut.
func (a *App) CutVersion(req CutRequest) (cur, next version.Version, err error) {
	if err := a.unitKnown(req.Unit); err != nil {
		return cur, next, err
	}
	if !validChannel(req.Channel) {
		return cur, next, fmt.Errorf("channel must be stable or beta, not %q", req.Channel)
	}
	cur, err = a.currentVersion(req.Unit)
	if err != nil {
		return cur, next, err
	}
	switch {
	case req.Version != "":
		next, err = version.Parse(req.Version)
		if err != nil {
			return cur, next, err
		}
	case req.Resume:
		un, err := a.Unfinished(req.Unit)
		if err != nil {
			return cur, next, err
		}
		if len(un) > 1 {
			return cur, next, fmt.Errorf("several unfinished cuts of %s; name the version to resume", req.Unit)
		}
		v := ""
		if len(un) == 1 {
			v = un[0].Version
		} else if v, err = a.pushedBumpVersion(req.Unit); err != nil {
			return cur, next, err
		}
		if v == "" {
			return cur, next, fmt.Errorf("no unfinished cut of %s to resume", req.Unit)
		}
		next, err = version.Parse(v)
		if err != nil {
			return cur, next, err
		}
	default:
		kind := req.Bump
		if kind == "" {
			kind = version.BumpPatch
			if req.Channel == publish.Beta {
				kind = version.BumpBeta
			}
		}
		next, err = cur.Next(kind)
		if err != nil {
			return cur, next, err
		}
	}
	if req.Channel == publish.Stable && next.IsPrerelease() {
		return cur, next, fmt.Errorf("%s is a pre-release; stable needs a final version (use --bump patch)", next)
	}
	if req.Channel == publish.Beta {
		if _, ok := next.BetaNumber(); !ok {
			return cur, next, fmt.Errorf("%s is not a beta version (X.Y.Z-beta.N); use --bump beta", next)
		}
	}
	return cur, next, nil
}

// pushedBumpVersion finds the cut that died after its release commit was made
// but before its state was saved: the newest "chore(release): <unit> <version>"
// commit that has no tag yet. It returns "" when there is none.
func (a *App) pushedBumpVersion(unit string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	g := publish.Git{Dir: a.cfg.Repo}
	push, forge, err := g.ResolveRemotes(ctx, "main", a.forgeHost(), a.cfg.PushRemote, a.cfg.ForgeRemote)
	if err != nil {
		return "", err
	}
	v, _, err := g.FindBump(ctx, push, "main", unit)
	if err != nil || v == "" {
		return "", err
	}
	if tagged, err := g.TagOnRemote(ctx, forge, publish.Tag(unit, v)); err != nil {
		return "", err
	} else if tagged {
		return "", nil // that release is finished
	}
	return v, nil
}

// Preflight checks everything a cut needs before it starts: version, git,
// secrets (found and proven; missing ones are asked through the Prompter),
// and parts. Nothing is built or pushed. Encrypted signing keys found but not
// opened yet count as ready: Cut asks for the release passphrase.
func (a *App) Preflight(ctx context.Context, req CutRequest) *PreflightReport {
	return a.preflight(ctx, req, a.newLookup(req.Unit), false)
}

// preflight with unlock (Cut only) also opens the signing keys: it asks for
// the release passphrase, once every other check has passed.
func (a *App) preflight(ctx context.Context, req CutRequest, lk *feedLookup, unlock bool) *PreflightReport {
	rep := &PreflightReport{Unit: req.Unit, Channel: req.Channel}
	add := func(name, state, detail string) { rep.Checks = append(rep.Checks, Check{name, state, detail}) }

	if req.Dry && req.Resume {
		add("resume", CheckFail, errDryResume.Error())
		return rep
	}
	cur, next, err := a.CutVersion(req)
	if err != nil {
		add("version", CheckFail, err.Error())
		return rep
	}
	rep.Current, rep.Version = cur.String(), next.String()
	if !req.Resume && next.Compare(cur) <= 0 {
		add("version", CheckFail, fmt.Sprintf("%s is not newer than the current %s", next, cur))
	} else {
		add("version", CheckOK, fmt.Sprintf("%s on %s (current %s)", next, req.Channel, cur))
	}
	if len(a.cfg.Parts(req.Unit)) == 0 {
		add("parts", CheckFail, "no parts are registered for "+req.Unit)
	} else {
		add("parts", CheckOK, fmt.Sprintf("%d parts", len(a.cfg.Parts(req.Unit))))
	}
	if st, detail := a.checkFeeds(ctx, req, next, lk); st != "" {
		add("feeds", st, detail)
	}
	if a.cfg.AuditFile != "" {
		// Release integrity gate: ordinary rows, so they block a cut like any
		// failing check but never stop the tool from opening.
		if err := CheckCleanTree(ctx, a.cfg.Repo); err != nil {
			add("clean tree", CheckFail, err.Error())
		} else {
			add("clean tree", CheckOK, "no uncommitted or untracked changes")
		}
		if err := CheckAuditFile(ctx, a.cfg.Repo, a.cfg.AuditFile); err != nil {
			add("release audit", CheckFail, err.Error())
		} else {
			add("release audit", CheckOK, "this commit passed the release audit")
		}
	}
	tag := publish.Tag(req.Unit, next.String())
	switch {
	case req.Dry:
		add("git", CheckOK, "dry run: works in a throwaway clone")
	case req.Resume:
		add("git", CheckOK, "resuming; the cut checks its own state")
	default:
		g := publish.Git{Dir: a.cfg.Repo}
		push, forge, err := g.ResolveRemotes(ctx, "main", a.forgeHost(), a.cfg.PushRemote, a.cfg.ForgeRemote)
		if err == nil {
			err = g.Preflight(ctx, "main", tag, push, forge)
		}
		if err == nil {
			err = g.CheckPushed(ctx, push, "main")
		}
		if err != nil {
			add("git", CheckFail, err.Error())
		} else if push == forge {
			add("git", CheckOK, "main, clean, tag "+tag+" free; "+push+" is the Forgejo remote")
		} else {
			add("git", CheckOK, "main, clean, tag "+tag+" free; push to "+push+", tag to "+forge)
		}
	}

	var need, keys []secrets.ID
	if a.cfg.Signer == nil {
		if pqUnit(req.Unit) {
			keys = append(keys, secrets.LunaFeedKey)
		} else {
			keys = append(keys, signingID(req.Unit))
		}
	}
	if req.Unit == "luna-android" {
		keys = append(keys, secrets.AndroidKeystore)
	}
	need = append(need, keys...)
	if !req.Dry && a.cfg.ForgeCreds == nil {
		need = append(need, secrets.ForgejoToken)
	}
	// The passphrase is asked only when the cut will go ahead: never while
	// another check already stops it.
	var unlockErr error
	if unlock && len(keys) > 0 && rep.OK() {
		unlockErr = a.sec.Unlock(ctx, keys...)
	}
	for _, id := range need {
		st := a.sec.Status(ctx, id)
		rep.Secrets = append(rep.Secrets, st)
		switch {
		case st.State == secrets.Proven:
			add(st.Label, CheckOK, st.Summary)
		case st.State == secrets.Locked && !unlock:
			add(st.Label, CheckOK, st.Summary)
		case st.State == secrets.Locked && unlockErr != nil:
			add(st.Label, CheckFail, unlockErr.Error())
		default:
			add(st.Label, CheckFail, st.Summary)
		}
	}
	return rep
}

// Cut builds and publishes one release: preflight, then publish.Run with the
// build, signer and forge clients wired in. Progress goes out as events.
func (a *App) Cut(ctx context.Context, req CutRequest) (res *CutResult, err error) {
	// The log is opened before preflight so an unwritable log stops the cut
	// up front. It sits outside the checkout and records the full test-gate
	// output as it streams, which is what makes a failed cut diagnosable
	// afterwards.
	log, logErr := a.openCutLog(req)
	if logErr != nil {
		return nil, logErr
	}
	a.emit.note(req.Unit, "cut log: %s", log.path)
	remove := a.emit.addSink(log.Event)
	defer remove()
	defer func() {
		log.Finish(res, err)
		if res != nil {
			res.LogPath = log.path
		}
		if err != nil {
			err = fmt.Errorf("%w (cut log: %s)", err, log.path)
		}
	}()
	if req.Dry && req.Resume {
		return nil, errDryResume
	}
	lk := a.newLookup(req.Unit) // one lookup of the live feeds for preflight, build and feed step
	// Preflight asks for the release passphrase and opens the signing keys;
	// once the cut has signed (or failed) they and the passphrase are wiped.
	defer a.sec.Wipe()
	rep := a.preflight(ctx, req, lk, true)
	for _, c := range rep.Checks {
		a.emit.emit(Event{Kind: EventNote, Unit: req.Unit, Message: fmt.Sprintf("preflight %s: %s %s", c.Name, c.State, c.Detail)})
	}
	if !rep.OK() {
		return nil, &PreflightError{rep}
	}
	_, next, _ := a.CutVersion(req)

	// Tests run before the bump commit is pushed, so a failing tree is never
	// released. A resume skips them: its bump commit is already out and passed.
	if a.cfg.TestGate != nil && !req.Resume && !req.SkipTests {
		profiles := TestProfiles(req.Unit)
		if len(profiles) == 0 {
			return nil, fmt.Errorf("no cut test profile for %q", req.Unit)
		}
		a.emit.note(req.Unit, "running tests through ./ci (%s), without resource limits", strings.Join(profiles, ", "))
		if err := a.cfg.TestGate(ctx, profiles, func(l string) { a.emit.note(req.Unit, "%s", a.Redact(l)) }); err != nil {
			return nil, fmt.Errorf("tests failed, nothing was released: %s", a.Redact(err.Error()))
		}
	}

	var signer publish.Signer
	if pqUnit(req.Unit) {
		var err error
		signer, err = a.lunaSigner(ctx)
		if err != nil {
			return nil, err
		}
	} else if a.cfg.Signer != nil {
		signer = a.cfg.Signer
	} else {
		sg, _ := a.sec.Signing(ctx, signingID(req.Unit))
		if sg == nil {
			return nil, errors.New("signing key is not available")
		}
		signer = secretSigner{sg}
	}
	cfg := publish.Config{
		Release: publish.Release{Unit: req.Unit, Version: next.String(), Channel: req.Channel, Notes: req.Notes},
		Repo:    a.cfg.Repo,
		Owner:   a.cfg.Owner, RepoName: a.cfg.RepoName,
		Origin: a.cfg.PushRemote, Forgejo: a.cfg.ForgeRemote, ForgeHost: a.forgeHost(),
		Bump:     a.bumpFunc(req.Unit, next, a.cfg.Now()),
		Signer:   signer,
		StateDir: a.cfg.StateDir, Dry: req.Dry, Resume: req.Resume,
		PollEvery: a.cfg.PollEvery, PollTimeout: a.cfg.PollTimeout, Now: a.cfg.Now,
		Log: func(f string, args ...any) { a.emit.note(req.Unit, f, args...) },
		OnStep: func(step, phase string, err error) {
			a.emit.emit(Event{Kind: EventCut, Unit: req.Unit, Step: step, Phase: phase, Err: err})
		},
	}
	if cfg.Release.Notes == "" && !req.Resume {
		// A resume keeps the notes saved with the cut (publish.State.Notes).
		cfg.Release.Notes, _ = a.DraftNotes(ctx, req.Unit)
	}
	if !req.Dry {
		creds := a.cfg.ForgeCreds
		if creds == nil {
			creds, _ = a.sec.Forgejo(ctx)
		}
		if creds == nil {
			return nil, errors.New("Forgejo token is not available")
		}
		cfg.Registry, cfg.Forge = a.registry(creds)
	}
	cfg.Build = a.cutBuild(req, next.String(), lk)
	cfg.Resolve = a.cutResolve(req, lk)

	pres, err := publish.Run(ctx, cfg)
	if err != nil {
		return nil, errors.New(a.Redact(err.Error()))
	}
	out := &CutResult{Unit: req.Unit, Version: next.String(), Channel: req.Channel, Dry: pres.Dry,
		SHA: pres.SHA, FeedSHA: pres.FeedSHA, Tag: pres.Tag, OutDir: pres.OutDir}
	reg := &publish.Registry{BaseURL: a.cfg.ForgejoURL, Owner: a.cfg.Owner}
	for _, f := range pres.Files {
		out.Files = append(out.Files, reg.FileURL(req.Unit, next.String(), f))
	}
	for _, ch := range pres.Channels {
		out.FeedURLs = append(out.FeedURLs, a.feedURL(req.Unit, ch))
	}
	return out, nil
}

// cutBuild is publish.Config.Build: build exactly the release SHA.
func (a *App) cutBuild(req CutRequest, ver string, lk *feedLookup) func(ctx context.Context, src publish.Source) (string, error) {
	return func(ctx context.Context, src publish.Source) (string, error) {
		// What earlier releases hold decides what gets rebuilt: if the feeds
		// cannot be read, stop before building anything.
		if _, err := lk.load(ctx); err != nil {
			return "", err
		}
		srcDir, sha, err := engine.ExportSource(ctx, src.Repo, src.SHA, a.cfg.CacheDir)
		if err != nil {
			return "", err
		}
		root := filepath.Join(a.cfg.CacheDir, "cut-dist")
		if req.Dry {
			// A dry run never shares (or wipes) the output of a real cut.
			root = filepath.Join(root, "dry")
		}
		dir := versionDir(root, req.Unit, ver)
		if err := os.RemoveAll(dir); err != nil { // nothing stale may be uploaded
			return "", err
		}
		plan := unitPlan{unit: req.Unit, version: ver, parts: a.cfg.Parts(req.Unit),
			bc: &engine.BuildContext{Engine: a.eng, Unit: req.Unit, Version: ver, Commit: sha, SrcDir: srcDir, OutRoot: root,
				Rebuild: req.Rebuild, Released: lk.released(ctx)}}
		if req.Unit == "luna-android" {
			sg, cleanup, err := a.androidSigning(ctx)
			if err != nil {
				return "", err
			}
			defer cleanup()
			plan.bc.AndroidSigning = sg
		}
		res, err := a.runPlans(ctx, []unitPlan{plan}, req.Jobs, req.HeavyJobs, true)
		if err != nil {
			return "", err
		}
		if !res.OK() {
			return "", res.FirstError()
		}
		if _, err := flatten(dir, a.cfg.FeedSpecs(req.Unit)); err != nil {
			return "", err
		}
		return dir, nil
	}
}

// cutResolve is publish.Config.Resolve.
func (a *App) cutResolve(req CutRequest, lk *feedLookup) func(ctx context.Context, src publish.Source, outDir string) (publish.Resolved, error) {
	return func(ctx context.Context, src publish.Source, outDir string) (publish.Resolved, error) {
		var r publish.Resolved
		specs := a.cfg.FeedSpecs(req.Unit)
		if len(specs) == 0 {
			names, err := publish.OutputFiles(outDir)
			if err != nil {
				return r, err
			}
			for _, n := range names {
				r.Parts = append(r.Parts, publish.PartSpec{Name: n, OS: "any", Arch: "any", File: n})
			}
			return r, nil
		}
		if _, err := lk.load(ctx); err != nil {
			return r, err
		}
		var err error
		if r.Parts, err = resolveSpecs(req.Unit, req.Channel, outDir, specs); err != nil {
			return r, err
		}
		if req.Unit == "luna" {
			if r.API, err = lunaAPI(ctx, src.Repo, src.SHA); err != nil {
				return r, err
			}
		}
		return r, nil
	}
}

// forgeHost is the host of the Forgejo base URL, which the git remote that
// receives the tag must point at.
func (a *App) forgeHost() string {
	u, err := url.Parse(a.cfg.ForgejoURL)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// checkFeeds compares the new version with what the live feeds say, so a cut
// that the feed step would refuse fails before anything is pushed: the
// version must be newer than the one published, and the clock must not be
// behind the last `published`. A resume skips the comparison (its own feed may
// be live already) but still needs the feeds to be readable.
func (a *App) checkFeeds(ctx context.Context, req CutRequest, next version.Version, lk *feedLookup) (state, detail string) {
	feeds, err := lk.load(ctx)
	if err != nil {
		return CheckFail, err.Error()
	}
	if req.Resume {
		return CheckOK, "feeds readable; resuming"
	}
	now := a.cfg.Now().UTC().Format(feed.TimeLayout)
	channels := []string{req.Channel}
	if req.Channel == publish.Stable {
		channels = append(channels, publish.Beta)
	}
	var seen []string
	for i, ch := range channels {
		f := feeds[ch]
		if f == nil {
			continue
		}
		seen = append(seen, ch+" "+f.Version)
		c, err := publish.CompareSemver(f.Version, next.String())
		if err != nil {
			return CheckFail, fmt.Sprintf("the %s feed has an unreadable version %q", ch, f.Version)
		}
		if i == 0 && c >= 0 {
			return CheckFail, fmt.Sprintf("the %s feed is already at %s; %s is not newer", ch, f.Version, next)
		}
		if c < 0 && f.Published > now {
			return CheckFail, fmt.Sprintf("the %s feed was published %s, which is after this computer's clock (%s); check the date and time", ch, f.Published, now)
		}
	}
	if len(seen) == 0 {
		return CheckOK, "no feed published yet"
	}
	return CheckOK, "published: " + strings.Join(seen, ", ")
}
