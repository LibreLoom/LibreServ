package parts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/engine"
)

func init() {
	o := &osBuilder{plans: map[*engine.BuildContext]*osPlan{}}
	Register("luna", &osPart{o, "os"}, &osPart{o, "installer"})
}

// File names, exactly as in the plan's parts table.
const (
	OSFile        = "luna-os-x86_64.img.zst"
	InstallerFile = "luna-rapidinstall-x86_64.iso.xz"

	osHashJob     = "luna/os:hash"
	osRootfsJob   = "luna/os:rootfs"
	osImageJob    = "luna/os:image"
	OSJob         = "luna/os"
	instLiveJob   = "luna/installer:live"
	instISOJob    = "luna/installer:iso"
	InstallerJob  = "luna/installer"
	osRootfsCache = "luna-os-rootfs"
)

// How a part's file comes about in this build.
//
// There is deliberately no "reuse the last release's file" case: the whole
// system is the image, so every release ships an image and an installer. The
// old reuse path is what let 0.0.4 publish a package holding nothing but a
// daemon binary.
type osAction int

const (
	osBuild  osAction = iota // build it
	osCached                 // an earlier local build has it: link it into the output
)

func (a osAction) String() string { return [...]string{"build", "cached"}[a] }

// osPlan is what the hash job decided; the later jobs of both parts read it.
type osPlan struct {
	mu sync.Mutex
	// osKey is what the image is keyed by (the OS input hash plus the packs'
	// keys), isoKey what the installer is made from.
	osKey, isoKey string
	// buildID uniquely identifies this invocation's rootfs across osRootfsJob
	// and osImageJob; packSums pins every pack digest selected at plan/pack
	// time so a concurrent replacement before unpack cannot be cached under osKey.
	buildID         string
	packSums        map[string]string
	unlockRootfs    func()
	stopCancelWatch func() bool
	os, inst        osAction
	decided         bool
}

func (pl *osPlan) setPackSum(name, sum string) {
	if sum == "" {
		return
	}
	pl.mu.Lock()
	defer pl.mu.Unlock()
	if pl.packSums == nil {
		pl.packSums = map[string]string{}
	}
	pl.packSums[name] = sum
}

func (pl *osPlan) packChecksumsString() string {
	pl.mu.Lock()
	defer pl.mu.Unlock()
	var parts []string
	for _, d := range packDefs {
		if sum := pl.packSums[d.name]; sum != "" {
			parts = append(parts, d.name+"="+sum)
		}
	}
	return strings.Join(parts, " ")
}

// armRootfsCancelRelease releases the rootfs lock if ctx is cancelled in the
// gap between osRootfsJob finishing and osImageJob starting.
func (pl *osPlan) armRootfsCancelRelease(ctx context.Context) {
	pl.mu.Lock()
	if pl.unlockRootfs == nil {
		pl.mu.Unlock()
		return
	}
	pl.stopCancelWatch = context.AfterFunc(ctx, pl.releaseRootfsLock)
	pl.mu.Unlock()
}

// disarmRootfsCancelRelease stops the gap watcher before osImageJob runs its
// container so a mid-container cancellation cannot release the lock while
// Podman is still using /rootfs. Returns false if the lock was already released.
func (pl *osPlan) disarmRootfsCancelRelease() bool {
	pl.mu.Lock()
	defer pl.mu.Unlock()
	if pl.stopCancelWatch != nil {
		stopped := pl.stopCancelWatch()
		pl.stopCancelWatch = nil
		if !stopped {
			return false
		}
	}
	return pl.unlockRootfs != nil
}

func (pl *osPlan) releaseRootfsLock() {
	pl.mu.Lock()
	stop := pl.stopCancelWatch
	unlock := pl.unlockRootfs
	pl.stopCancelWatch = nil
	pl.unlockRootfs = nil
	pl.mu.Unlock()
	if stop != nil {
		stop()
	}
	if unlock != nil {
		unlock()
	}
}

// osBuilder holds the plans of the builds in flight. The os and installer
// parts share it: the installer needs the OS decision.
type osBuilder struct {
	mu    sync.Mutex
	plans map[*engine.BuildContext]*osPlan
}

func (o *osBuilder) plan(b *engine.BuildContext) *osPlan {
	o.mu.Lock()
	defer o.mu.Unlock()
	p := o.plans[b]
	if p == nil {
		p = &osPlan{buildID: newRootfsBuildID()}
		o.plans[b] = p
	}
	return p
}

// osPart is "os" (the slot image) or "installer" (the rapidinstall ISO).
type osPart struct {
	o    *osBuilder
	name string
}

func (p *osPart) Name() string { return p.name }
func (*osPart) Unit() string   { return "luna" }

func (p *osPart) Jobs(b *engine.BuildContext) ([]engine.Job, error) {
	if p.name == "os" {
		return p.o.osJobs(b), nil
	}
	return p.o.installerJobs(b), nil
}

// logFunc is JobRun.Logf.
type logFunc func(format string, a ...any)

// osHTTP downloads released files. Tests replace it.
var osHTTP = &http.Client{}

func (o *osBuilder) osJobs(b *engine.BuildContext) []engine.Job {
	pl := o.plan(b)
	// The skip decision belongs to the hash job (it runs first, and is cheap);
	// the rest of the chain only follows it.
	action := func() osAction { pl.mu.Lock(); defer pl.mu.Unlock(); return pl.os }
	jobs := []engine.Job{
		{ID: osHashJob, Title: "Luna OS inputs",
			Run: func(ctx context.Context, j *engine.JobRun) error { return o.decide(ctx, b, j, pl) }},
	}
	// The editor packs are part of the image, so they are built before the
	// rootfs and mounted into it. They are code, not data: nothing executable
	// lives on the data partition.
	for _, d := range packDefs {
		jobs = append(jobs, engine.Job{ID: packJobID(d.name), Title: d.title, Heavy: d.heavy, Deps: []string{osHashJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				if a := action(); a != osBuild {
					j.Logf("skipped: the OS image is %s", a)
					return nil
				}
				return buildPack(ctx, b, j, d, pl)
			}})
	}
	jobs = append(jobs,
		engine.Job{ID: osRootfsJob, Title: "Luna OS root filesystem", Heavy: true,
			Deps: append([]string{osHashJob, LunadJob}, packJobIDs()...),
			Run: func(ctx context.Context, j *engine.JobRun) error {
				if a := action(); a != osBuild {
					j.Logf("skipped: the OS image is %s", a)
					return nil
				}
				unlock, err := lockRootfsVolume(ctx, b)
				if err != nil {
					return err
				}
				pl.mu.Lock()
				pl.unlockRootfs = unlock
				buildID := pl.buildID
				pl.mu.Unlock()
				packSums := pl.packChecksumsString()
				spec, err := osRootfsSpecWith(b, buildID, packSums)
				if err != nil {
					pl.releaseRootfsLock()
					return err
				}
				if err := j.Container(ctx, spec); err != nil {
					pl.releaseRootfsLock()
					return err
				}
				// Container exited cleanly; arm cancellation cleanup only for
				// the gap until osImageJob starts (so cancellation during the
				// container never releases the lock while Podman still uses it).
				pl.armRootfsCancelRelease(ctx)
				return nil
			}},
		engine.Job{ID: osImageJob, Title: "Luna OS image", Heavy: true, Deps: []string{osRootfsJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				defer pl.releaseRootfsLock()
				if action() != osBuild {
					return nil
				}
				if !pl.disarmRootfsCancelRelease() {
					if err := ctx.Err(); err != nil {
						return err
					}
					return fmt.Errorf("rootfs lock was released before image step started")
				}
				pl.mu.Lock()
				buildID := pl.buildID
				pl.mu.Unlock()
				packSums := pl.packChecksumsString()
				spec, err := osImageSpecWith(b, buildID, packSums)
				if err != nil {
					return err
				}
				return j.Container(ctx, spec)
			}},
		engine.Job{ID: OSJob, Title: "Luna OS " + b.Version, Deps: []string{osImageJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				pl.mu.Lock()
				act, key := pl.os, pl.osKey
				pl.mu.Unlock()
				if act == osBuild {
					forgetLunadVersion(b, "luna-os", key) // never keep an older build's answer
				}
				if err := finishFile(b, j.Logf, "os", OSFile, "luna-os", key, act, osSidecars(OSFile)); err != nil {
					return err
				}
				if act == osBuild {
					// A cut may only take this image from the cache later if it
					// was built with a release daemon, never a dev one.
					return recordLunadVersion(b, "luna-os", key, b.Version)
				}
				return nil
			}},
	)
	return jobs
}

func (o *osBuilder) installerJobs(b *engine.BuildContext) []engine.Job {
	pl := o.plan(b)
	action := func() osAction { pl.mu.Lock(); defer pl.mu.Unlock(); return pl.inst }
	return []engine.Job{
		{ID: instLiveJob, Title: "Installer live system", Heavy: true, Deps: []string{osHashJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				if a := action(); a != osBuild {
					j.Logf("skipped: the installer is %s", a)
					return nil
				}
				return j.Container(ctx, instLiveSpec(b))
			}},
		{ID: instISOJob, Title: "Installer ISO", Heavy: true, Deps: []string{instLiveJob, OSJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				if action() != osBuild {
					return nil
				}
				payload, err := o.payload(ctx, b, j, pl)
				if err != nil {
					return err
				}
				spec, err := instISOSpec(b, payload)
				if err != nil {
					return err
				}
				return j.Container(ctx, spec)
			}},
		{ID: InstallerJob, Title: "Installer " + b.Version, Deps: []string{instISOJob},
			Run: func(ctx context.Context, j *engine.JobRun) error {
				pl.mu.Lock()
				act, key := pl.inst, pl.isoKey
				pl.mu.Unlock()
				if act == osBuild {
					forgetLunadVersion(b, "luna-installer", key)
				}
				if err := finishFile(b, j.Logf, "installer", InstallerFile, "luna-installer", key, act, osSidecars(InstallerFile)); err != nil {
					return err
				}
				if act == osBuild {
					// The ISO carries the OS image, so it carries that daemon.
					lv := b.Version
					if osAct, osKey := func() (osAction, string) { pl.mu.Lock(); defer pl.mu.Unlock(); return pl.os, pl.osKey }(); osAct == osCached {
						lv = cachedLunadVersion(b, "luna-os", osKey)
					}
					return recordLunadVersion(b, "luna-installer", key, lv)
				}
				return nil
			}},
	}
}

// ---- the decision

// osInputs reads what the OS image and the installer are made from.
func (o *osBuilder) decide(ctx context.Context, b *engine.BuildContext, j *engine.JobRun, pl *osPlan) error {
	hash, err := osInputHash(ctx, b, j)
	if err != nil {
		return err
	}
	packKeys := map[string]string{}
	pinnedPackSums := map[string]string{}
	for _, d := range packDefs {
		k, err := packKey(b, d)
		if err != nil {
			return err
		}
		packKeys[d.name] = k
		if raw, ok := strings.CutPrefix(k, "given:"); ok {
			if fields := strings.Fields(raw); len(fields) > 0 {
				pinnedPackSums[d.name] = fields[0]
			}
		}
	}
	// The image carries the packs, so a changed pack must rebuild it. The OS
	// input hash alone does not know about them.
	osKey := osImageKey(hash, packKeys, b.Commit, b.Version)
	key, err := installerKey(filepath.Join(b.SrcDir, "luna", "os"), osKey, packKeys)
	if err != nil {
		return err
	}
	j.Logf("OS inputs %s (image key %s), installer inputs %s", hash[:12], osKey[:12], key[:12])

	osAct, why := decide(decideIn{
		force:  b.Rebuild || b.Named("os"),
		cached: cacheUsable(b, "luna-os", osKey, OSFile),
	})
	j.Logf("OS image: %s (%s)", osAct, why)

	instAct, why := decide(decideIn{
		force:  b.Rebuild || b.Named("installer"),
		cached: cacheUsable(b, "luna-installer", key, InstallerFile),
	})
	j.Logf("installer: %s (%s)", instAct, why)
	if instAct == osBuild && packsFromDir() {
		// Packs given by hand are never built here, so check them before the
		// long jobs start.
		if err := checkPacks(b, j.Logf); err != nil {
			return err
		}
	}

	pl.mu.Lock()
	defer pl.mu.Unlock()
	pl.osKey, pl.isoKey, pl.os, pl.inst, pl.decided = osKey, key, osAct, instAct, true
	if len(pinnedPackSums) > 0 {
		pl.packSums = pinnedPackSums
	}
	return nil
}

// osImageKey is the cache key of the OS image: its input hash plus what the
// packs are made from, the application source commit and the stamped version.
// The daemon embeds the UI; both must invalidate the complete image cache.
func osImageKey(osHash string, packKeys map[string]string, commit, ver string) string {
	names := make([]string, 0, len(packKeys))
	for n := range packKeys {
		names = append(names, n)
	}
	sort.Strings(names)
	h := sha256.New()
	zstdThreads, zstdLevel, zstdLong := os.Getenv("ZSTD_THREADS"), os.Getenv("ZSTD_LEVEL"), os.Getenv("ZSTD_LONG")
	if zstdThreads == "" {
		zstdThreads = "3"
	}
	if zstdLevel == "" {
		zstdLevel = "19"
	}
	fmt.Fprintf(
		h,
		"os=%s\ncommit=%s\nversion=%s\nzstd=%s/%s/%s\n",
		osHash,
		commit,
		ver,
		zstdThreads,
		zstdLevel,
		zstdLong,
	)
	for _, n := range names {
		fmt.Fprintf(h, "pack=%s %s\n", n, packKeys[n])
	}
	return hex.EncodeToString(h.Sum(nil))
}

// decideIn is everything decide looks at.
type decideIn struct {
	force  bool
	cached bool
}

// decide picks what to do about one file, and says why in plain words.
//
//	named in --parts or forced            -> build
//	same inputs as an earlier local build -> cached (link it)
//	otherwise                             -> build
//
// A file is never taken from an earlier *release*: the image is the product,
// so a release that did not build one would ship nothing.
func decide(in decideIn) (osAction, string) {
	if in.force {
		return osBuild, "asked for"
	}
	if in.cached {
		return osCached, "built before from the same inputs"
	}
	return osBuild, "no earlier build from these inputs"
}

func osInputHash(ctx context.Context, b *engine.BuildContext, j *engine.JobRun) (string, error) {
	dir, err := lunaWorkDir(b, "os-hash")
	if err != nil {
		return "", err
	}
	out := filepath.Join(dir, "os-input-hash")
	os.Remove(out)
	spec := lunaShell(engine.RunSpec{
		Name:    "luna-os-hash",
		Image:   "luna-os",
		Mounts:  []engine.Mount{osSrcMount(b), {Host: dir, Target: "/w"}},
		Env:     osEnv(),
		Network: "none",
		Memory:  "256m",
	}, "sh", "os-hash.sh")
	if err := j.Container(ctx, spec); err != nil {
		return "", err
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		return "", err
	}
	h := strings.TrimSpace(string(raw))
	if len(h) != 64 || strings.Trim(h, "0123456789abcdef") != "" {
		return "", fmt.Errorf("input-hash.sh printed %q, not a sha256", h)
	}
	return h, nil
}

// osEnv passes through the knobs input-hash.sh and the build steps read, so a
// forced refresh or a pinned Alpine release behaves as with the dev wrappers.
func osEnv() map[string]string {
	env := map[string]string{}
	for _, k := range []string{"LUNA_OS_REFRESH", "ALPINE_VERSION", "CLOUDFLARED_VERSION", "DBIP_VERSION", "DBIP_SHA256", "SIZE_MB", "ZSTD_THREADS", "ZSTD_LEVEL", "ZSTD_LONG"} {
		if v := os.Getenv(k); v != "" {
			env[k] = v
		}
	}
	return env
}

// installerKey hashes what the ISO is made from besides the OS image's own
// inputs: the live system, the installer scripts and the packs (by their keys).
func installerKey(osDir, osHash string, packKeys map[string]string) (string, error) {
	var files []string
	add := func(rel string) error {
		st, err := os.Stat(filepath.Join(osDir, rel))
		if err != nil {
			return err
		}
		if !st.IsDir() {
			files = append(files, rel)
			return nil
		}
		return filepath.WalkDir(filepath.Join(osDir, rel), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.Type().IsRegular() {
				r, _ := filepath.Rel(osDir, p)
				files = append(files, filepath.ToSlash(r))
			}
			return nil
		})
	}
	for _, rel := range []string{"debian-live/config", "iso/find-media.sh", "rapidinstall.sh",
		"lib/disk.sh", "lib/flash-disk.sh", "lib/console.sh", "lib/factory-assets.sh",
		"build/iso.sh", "build/live.sh", "build/iso-customize.sh", "build/Containerfile.iso"} {
		if err := add(rel); err != nil {
			return "", err
		}
	}
	sort.Strings(files)
	h := sha256.New()
	fmt.Fprintf(h, "os=%s\nlive_refresh=%s\n", osHash, os.Getenv("LUNA_LIVE_REFRESH"))
	for _, f := range files {
		b, err := os.ReadFile(filepath.Join(osDir, filepath.FromSlash(f)))
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "file=%s %x\n", f, sha256.Sum256(b))
	}
	// The packs enter through what they are made from (their pinned upstream
	// versions, see packKey), known before they are built, so the key does
	// not change when a pack is built after the decision.
	names := make([]string, 0, len(packKeys))
	for n := range packKeys {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		fmt.Fprintf(h, "pack=%s %s\n", n, packKeys[n])
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// packsFromDir is true when LUNA_PACKS_DIR hands over finished packs: they
// are used as they are and never built.
func packsFromDir() bool { return os.Getenv("LUNA_PACKS_DIR") != "" }

// packDef is one pack the installer carries. Its job runs the repo's pack
// script in a container (network allowed: it downloads the pinned upstream).
type packDef struct {
	name, file, title string
	heavy             bool
	// inputs are the repo files the pack is made from: the scripts that pin
	// the upstream versions and checksums, and the image they run in.
	inputs []string
	env    map[string]string
}

var packDefs = []packDef{
	{name: "eurooffice", file: "eurooffice-pack.tar.zst", title: "EuroOffice pack", heavy: true,
		inputs: []string{"luna/scripts/install-eurooffice-assets.sh", "luna/scripts/build-eurooffice-pack.sh",
			"luna/scripts/dedupe-office-fonts.py", "luna/scripts/precompress-pack.sh",
			"luna/web/public/office-x2t-worker.js", "luna/web/public/licenses/agpl-3.0.txt",
			"infra/release/images/luna-eurooffice/Containerfile"},
		env: map[string]string{"EUROOFFICE_IN_IMAGE": "/var/www/euro-office/documentserver", "LUNA_DATA_DIR": "/work/none"}},
	{name: "drawio", file: "drawio-pack.tar.zst", title: "draw.io pack",
		inputs: []string{"luna/scripts/install-drawio-assets.sh", "luna/scripts/build-drawio-pack.sh",
			"infra/release/images/luna-drawio/Containerfile"},
		env: map[string]string{"LUNA_DATA_DIR": "/work/none"}},
	{name: "models", file: "models-pack.tar.zst", title: "Search models pack",
		inputs: []string{"luna/scripts/build-models-pack.sh", "infra/release/images/luna-models/Containerfile"}},
}

func packJobID(name string) string { return "luna/installer:pack-" + name }

// packJobIDs are the jobs of every pack the image carries.
func packJobIDs() []string {
	ids := make([]string, 0, len(packDefs))
	for _, d := range packDefs {
		ids = append(ids, packJobID(d.name))
	}
	return ids
}

// packsDir is where the packs are kept: LUNA_PACKS_DIR, else <cache>/luna-packs.
func packsDir(b *engine.BuildContext) string {
	if d := os.Getenv("LUNA_PACKS_DIR"); d != "" {
		return d
	}
	return filepath.Join(b.Engine.CacheDir(), "luna-packs")
}

// packKey says what a pack is made from. Built here, it is a hash of the
// scripts and image that pin the upstream versions (the scripts verify every
// download by sha256, or by image digest), so a pack is fetched once and
// rebuilt only when a pin or a script changes. A pack handed over in
// LUNA_PACKS_DIR is keyed by its own .sha256 file and must be present before
// the image key is calculated.
func packKey(b *engine.BuildContext, d packDef) (string, error) {
	if packsFromDir() {
		dir := packsDir(b)
		p := filepath.Join(dir, d.file)
		if !fileOK(p) {
			return "", fmt.Errorf("missing %s in LUNA_PACKS_DIR (%s)", d.file, dir)
		}
		raw, err := os.ReadFile(p + ".sha256")
		if err != nil {
			return "", fmt.Errorf("missing %s.sha256 in LUNA_PACKS_DIR (%s): %w", d.file, dir, err)
		}
		fields := strings.Fields(string(raw))
		if len(fields) == 0 {
			return "", fmt.Errorf("empty %s.sha256 in LUNA_PACKS_DIR (%s)", d.file, dir)
		}
		return "given:" + fields[0], nil
	}
	h := sha256.New()
	for _, rel := range d.inputs {
		raw, err := os.ReadFile(filepath.Join(b.SrcDir, filepath.FromSlash(rel)))
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "file=%s %x\n", rel, sha256.Sum256(raw))
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// readPackKeyRecord reads `<pack>.key` in one call, returning the recipe key
// (line 1) and the optional embedded sha256 digest (line 2: `sha256=<hex>`).
func readPackKeyRecord(p string) (key, digest string, ok bool) {
	raw, err := os.ReadFile(p + ".key")
	if err != nil {
		return "", "", false
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) == "" {
		return "", "", false
	}
	key = strings.TrimSpace(lines[0])
	for _, line := range lines[1:] {
		if d, found := strings.CutPrefix(strings.TrimSpace(line), "sha256="); found && d != "" {
			digest = d
			break
		}
	}
	return key, digest, true
}

// currentPackDigest returns the paired sha256 digest when the cached pack
// matches key (legacy one-line `.key` files without a paired digest and
// records whose `.sha256` sidecar disagrees with `.key` miss so they rebuild).
func currentPackDigest(b *engine.BuildContext, d packDef, key string) (string, bool) {
	p := filepath.Join(packsDir(b), d.file)
	got, digest, ok := readPackKeyRecord(p)
	if !ok || got != key || digest == "" || !fileOK(p) {
		return "", false
	}
	raw, err := os.ReadFile(p + ".sha256")
	if err != nil {
		return "", false
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 || fields[0] != digest {
		return "", false
	}
	return digest, true
}

// packCurrent reports whether the cached pack was made from key with a paired digest.
func packCurrent(b *engine.BuildContext, d packDef, key string) bool {
	_, ok := currentPackDigest(b, d, key)
	return ok
}

// buildPack makes sure the pack is in packsDir, building it when its key
// changed. It writes only there and to its scratch volume.
func buildPack(ctx context.Context, b *engine.BuildContext, j *engine.JobRun, d packDef, pl *osPlan) error {
	if packsFromDir() {
		j.Logf("using the pack from LUNA_PACKS_DIR (%s)", packsDir(b))
		return nil
	}
	key, err := packKey(b, d)
	if err != nil {
		return err
	}
	digest, ok := currentPackDigest(b, d, key)
	if ok {
		j.Logf("%s: up to date (inputs %s)", d.file, key[:12])
	} else {
		spec, err := packSpec(b, d, key)
		if err != nil {
			return err
		}
		if err := j.Container(ctx, spec); err != nil {
			return err
		}
		digest, ok = currentPackDigest(b, d, key)
	}
	// Pin the digest paired atomically inside `<pack>.key` for this recipe key
	// so osRootfsJob/05.frag rejects a pack replaced before unpack.
	if !ok {
		return fmt.Errorf("%s changed or lacks paired digest for inputs %s", d.file, key[:12])
	}
	if pl != nil {
		pl.setPackSum(d.name, digest)
	}
	return nil
}

func packSpec(b *engine.BuildContext, d packDef, key string) (engine.RunSpec, error) {
	dir := packsDir(b)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return engine.RunSpec{}, err
	}
	env := map[string]string{"PACK": d.name, "PACK_FILE": d.file, "PACK_KEY": key}
	for k, v := range d.env {
		env[k] = v
	}
	return lunaShell(engine.RunSpec{
		Name:  "luna-pack-" + d.name,
		Image: "luna-" + d.name,
		Mounts: []engine.Mount{{Host: filepath.Join(b.SrcDir, "luna"), Target: "/luna", ReadOnly: true},
			{Host: dir, Target: "/packs"}},
		Caches: []engine.Cache{{Volume: "luna-pack-" + d.name + "-work", Target: "/work"}},
		Env:    env,
		Memory: "4g",
	}, "sh", "os-pack.sh"), nil
}

// osPacks lists the pack files (each tarball and its .sha256) found in packsDir.
func osPacks(b *engine.BuildContext) []string {
	var out []string
	for _, d := range packDefs {
		p := filepath.Join(packsDir(b), d.file)
		if fileOK(p) && fileOK(p+".sha256") {
			out = append(out, p, p+".sha256")
		}
	}
	return out
}

// checkPacks logs a missing pack. A release build (a cut) refuses to go on:
// an image without an editor must never ship by accident. A dev build only
// warns, because the packs are large downloads.
func checkPacks(b *engine.BuildContext, logf logFunc) error {
	have := osPacks(b)
	var missing []string
	for _, d := range packDefs {
		if !containsBase(have, d.file) {
			missing = append(missing, d.file)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	dir := packsDir(b)
	if b.Released != nil {
		return fmt.Errorf("the OS image must carry its packs, but %s is missing in %s", strings.Join(missing, ", "), dir)
	}
	for _, m := range missing {
		logf("warning: no %s in %s: this image will lack it", m, dir)
	}
	return nil
}

func containsBase(paths []string, base string) bool {
	for _, p := range paths {
		if filepath.Base(p) == base {
			return true
		}
	}
	return false
}

// ---- local cache of finished files, keyed by their inputs

func cacheDirFor(b *engine.BuildContext, kind, key string) string {
	return filepath.Join(b.Engine.CacheDir(), kind, key)
}

func cacheHas(b *engine.BuildContext, kind, key, file string) bool {
	return fileOK(filepath.Join(cacheDirFor(b, kind, key), file))
}

// lunadVersionFile sits next to a cached file and names the lunad version
// that is inside it (the image carries lunad; the ISO carries the image).
const lunadVersionFile = "lunad-version"

func recordLunadVersion(b *engine.BuildContext, kind, key, ver string) error {
	return os.WriteFile(filepath.Join(cacheDirFor(b, kind, key), lunadVersionFile), []byte(ver+"\n"), 0o644)
}

func forgetLunadVersion(b *engine.BuildContext, kind, key string) {
	os.Remove(filepath.Join(cacheDirFor(b, kind, key), lunadVersionFile))
}

func cachedLunadVersion(b *engine.BuildContext, kind, key string) string {
	raw, err := os.ReadFile(filepath.Join(cacheDirFor(b, kind, key), lunadVersionFile))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

// cacheUsable requires the exact daemon version as well as the image key,
// which includes the exported commit. A release must never relabel old software.
func cacheUsable(b *engine.BuildContext, kind, key, file string) bool {
	return cacheHas(b, kind, key, file) && cachedLunadVersion(b, kind, key) == b.Version
}

func fileOK(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular() && st.Size() > 0
}

// osSidecars lists the extra files that travel with a part's file. There are
// none: the input record existed so the next release could decide whether to
// reuse the file, and nothing is reused any more.
func osSidecars(string) []string { return nil }

// finishFile closes a part: after a build it keeps a copy in the cache (only
// the newest per kind); for a cached file it links the copy into the output.
// Every release ships both files, so there is no "produce nothing" case.
func finishFile(b *engine.BuildContext, logf logFunc, part, file, kind, key string, act osAction, sidecars []string) error {
	out := b.PartOutDir(part)
	dst := filepath.Join(out, file)
	switch act {
	case osCached:
		dir := cacheDirFor(b, kind, key)
		if err := os.MkdirAll(out, 0o755); err != nil {
			return err
		}
		for _, n := range append([]string{file}, sidecars...) {
			src := filepath.Join(dir, n)
			if !fileOK(src) {
				continue
			}
			if err := linkFile(src, filepath.Join(out, n)); err != nil {
				return err
			}
		}
		logf("%s: linked from the cache (%s)", file, dir)
		return nil
	}
	if !fileOK(dst) {
		return fmt.Errorf("%s was not produced in %s", file, out)
	}
	dir := cacheDirFor(b, kind, key)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	for _, n := range append([]string{file}, sidecars...) {
		if err := linkFile(filepath.Join(out, n), filepath.Join(dir, n)); err != nil {
			return err
		}
	}
	// Keep only the newest of each kind: these files are hundreds of MB.
	ents, _ := os.ReadDir(filepath.Dir(dir))
	for _, e := range ents {
		if e.IsDir() && e.Name() != key {
			os.RemoveAll(filepath.Join(filepath.Dir(dir), e.Name()))
		}
	}
	st, _ := os.Stat(dst)
	logf("%s (%d bytes)", dst, st.Size())
	return nil
}

// linkFile hard-links src at dst (no second copy of a multi-GB file), or
// copies when they sit on different filesystems.
func linkFile(src, dst string) error {
	os.Remove(dst)
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

// ---- the installer's payload

// payload fills the directory iso.sh embeds: the exact .img.zst this release
// ships (built now, or linked from the cache) with its .sha256, and the packs
// when present.
func (o *osBuilder) payload(ctx context.Context, b *engine.BuildContext, j *engine.JobRun, pl *osPlan) (string, error) {
	dir, err := lunaWorkDir(b, "installer-payload")
	if err != nil {
		return "", err
	}
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		os.RemoveAll(filepath.Join(dir, e.Name()))
	}
	img := filepath.Join(dir, OSFile)
	built := filepath.Join(b.PartOutDir("os"), OSFile)
	if !fileOK(built) {
		return "", fmt.Errorf("%s is missing: the OS image was not built", built)
	}
	if err := linkFile(built, img); err != nil {
		return "", err
	}
	sum, err := sha256File(img)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(img+".sha256", []byte(sum+"  "+OSFile+"\n"), 0o644); err != nil {
		return "", err
	}
	return dir, nil
}

func sha256File(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// ---- container specs

func osSrcMount(b *engine.BuildContext) engine.Mount {
	return engine.Mount{Host: filepath.Join(b.SrcDir, "luna", "os"), Target: "/luna/os", ReadOnly: true}
}

// euroofficeSourceInputFiles matches the recipe inputs hashed into
// pack-inputs.sha256 by luna/scripts/install-eurooffice-assets.sh.
var euroofficeSourceInputFiles = []string{
	"scripts/install-eurooffice-assets.sh",
	"scripts/dedupe-office-fonts.py",
	"scripts/precompress-pack.sh",
	"web/public/office-x2t-worker.js",
	"web/public/licenses/agpl-3.0.txt",
}

func euroofficeSourceInputs(b *engine.BuildContext) (string, error) {
	h := sha256.New()
	for _, rel := range euroofficeSourceInputFiles {
		raw, err := os.ReadFile(filepath.Join(b.SrcDir, "luna", filepath.FromSlash(rel)))
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "file=%s %x\n", rel, sha256.Sum256(raw))
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func newRootfsBuildID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		h := sha256.Sum256([]byte(fmt.Sprintf("%d", os.Getpid())))
		return hex.EncodeToString(h[:16])
	}
	return hex.EncodeToString(raw[:])
}

func rootfsBuildID(b *engine.BuildContext) string {
	h := sha256.New()
	fmt.Fprintf(h, "version=%s\ncommit=%s\nout=%s\n", b.Version, b.Commit, b.OutRoot)
	return hex.EncodeToString(h.Sum(nil))[:32]
}

// userLockDir returns a stable per-user directory aligned with rootless Podman
// storage (independent of TMPDIR and XDG_CACHE_HOME).
func userLockDir() (string, error) {
	if d := os.Getenv("XDG_DATA_HOME"); d != "" {
		return filepath.Join(d, "luna", "locks"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "share", "luna", "locks"), nil
}

// lockRootfsVolume serializes concurrent release builds sharing osRootfsCache
// across both the rootfs and image container steps, respecting ctx cancellation.
// The lock path is scoped to the Podman volume identity under a stable per-user
// directory (independent of TMPDIR and XDG_CACHE_HOME).
func lockRootfsVolume(ctx context.Context, _ *engine.BuildContext) (func(), error) {
	dir, err := userLockDir()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	p := filepath.Join(dir, engine.VolumePrefix+osRootfsCache+".lock")
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if err != syscall.EWOULDBLOCK && err != syscall.EAGAIN && err != syscall.EINTR {
			_ = f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

func osRootfsSpec(b *engine.BuildContext) (engine.RunSpec, error) {
	return osRootfsSpecWith(b, rootfsBuildID(b), "")
}

func osRootfsSpecWith(b *engine.BuildContext, buildID, packSums string) (engine.RunSpec, error) {
	lunad := b.PartOutDir("lunad")
	console := filepath.Dir(LunaConsolePath(b))
	for _, p := range []string{filepath.Join(lunad, LunadFile), LunaConsolePath(b)} {
		if !fileOK(p) {
			return engine.RunSpec{}, fmt.Errorf("%s is missing: lunad must be built first", p)
		}
	}
	expectedPackInputs, err := euroofficeSourceInputs(b)
	if err != nil {
		return engine.RunSpec{}, err
	}
	if buildID == "" {
		buildID = newRootfsBuildID()
	}
	env := osEnv()
	env["LUNA_CACHE_DIR"] = "/cache"
	env["LUNAD_BIN"] = "/in/lunad/" + LunadFile
	env["LUNA_CONSOLE_BIN"] = "/in/console/" + lunaConsoleName
	env["EXPECTED_EUROOFFICE_PACK_INPUTS"] = expectedPackInputs
	env["ROOTFS_BUILD_ID"] = buildID
	if packSums != "" {
		env["EXPECTED_PACK_CHECKSUMS"] = packSums
	}
	// The editor packs are baked into the image, so they are mounted into the
	// rootfs build. Missing software is an error for every image build.
	packs := packsDir(b)
	// The mount needs a host path that exists even when a dev build has no
	// packs yet; the rootfs step reports the missing pack.
	if err := os.MkdirAll(packs, 0o755); err != nil {
		return engine.RunSpec{}, err
	}
	return (engine.RunSpec{
		Name:  "luna-os-rootfs",
		Image: "luna-os",
		Mounts: []engine.Mount{osSrcMount(b),
			{Host: lunad, Target: "/in/lunad", ReadOnly: true},
			{Host: console, Target: "/in/console", ReadOnly: true},
			{Host: packs, Target: "/in/packs", ReadOnly: true}},
		Caches: []engine.Cache{{Volume: osRootfsCache, Target: "/rootfs"}, {Volume: "luna-os-cache", Target: "/cache"}},
		Env:    env,
		Memory: "3g",
		Cmd:    []string{"sh", "/luna/os/build/rootfs.sh"},
	}), nil
}

func expectedPackChecksums(b *engine.BuildContext) string {
	dir := packsDir(b)
	var parts []string
	for _, d := range packDefs {
		raw, err := os.ReadFile(filepath.Join(dir, d.file+".sha256"))
		if err != nil {
			continue
		}
		fields := strings.Fields(string(raw))
		if len(fields) > 0 {
			parts = append(parts, d.name+"="+fields[0])
		}
	}
	return strings.Join(parts, " ")
}

func osImageSpec(b *engine.BuildContext) (engine.RunSpec, error) {
	return osImageSpecWith(b, rootfsBuildID(b), "")
}

func osImageSpecWith(b *engine.BuildContext, buildID, packSums string) (engine.RunSpec, error) {
	out := b.PartOutDir("os")
	if err := os.MkdirAll(out, 0o755); err != nil {
		return engine.RunSpec{}, err
	}
	expectedPackInputs, err := euroofficeSourceInputs(b)
	if err != nil {
		return engine.RunSpec{}, err
	}
	if buildID == "" {
		buildID = rootfsBuildID(b)
	}
	env := osEnv()
	env["EXPECTED_EUROOFFICE_PACK_INPUTS"] = expectedPackInputs
	env["EXPECTED_ROOTFS_BUILD_ID"] = buildID
	if packSums == "" {
		packSums = expectedPackChecksums(b)
	}
	if packSums != "" {
		env["EXPECTED_PACK_CHECKSUMS"] = packSums
	}
	return (engine.RunSpec{
		Name:   "luna-os-image",
		Image:  "luna-os",
		Out:    out,
		Mounts: []engine.Mount{osSrcMount(b)},
		Caches: []engine.Cache{{Volume: osRootfsCache, Target: "/rootfs"}},
		Env:    env,
		Memory: "3g",
		Cmd:    []string{"sh", "/luna/os/build/image.sh"},
	}), nil
}

func instEnv() map[string]string {
	env := map[string]string{}
	if v := os.Getenv("LUNA_LIVE_REFRESH"); v != "" {
		env["LUNA_LIVE_REFRESH"] = v
	}
	return env
}

func instLiveSpec(b *engine.BuildContext) engine.RunSpec {
	env := instEnv()
	env["LIVE_ONLY"] = "1"
	return (engine.RunSpec{
		Name:   "luna-live",
		Image:  "luna-iso",
		Mounts: []engine.Mount{osSrcMount(b)},
		Caches: []engine.Cache{{Volume: "luna-iso-cache", Target: "/cache"}},
		Env:    env,
		Memory: "3g",
		Cmd:    []string{"sh", "/luna/os/build/iso.sh"},
	})
}

func instISOSpec(b *engine.BuildContext, payload string) (engine.RunSpec, error) {
	out := b.PartOutDir("installer")
	if err := os.MkdirAll(out, 0o755); err != nil {
		return engine.RunSpec{}, err
	}
	return lunaShell(engine.RunSpec{
		Name:   "luna-iso",
		Image:  "luna-iso",
		Out:    out,
		Mounts: []engine.Mount{osSrcMount(b), {Host: payload, Target: "/payload", ReadOnly: true}},
		Caches: []engine.Cache{{Volume: "luna-iso-cache", Target: "/cache"}},
		Env:    instEnv(),
		Memory: "3g",
	}, "sh", "os-iso.sh"), nil
}
