package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"aead.dev/minisign"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/engine"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/parts"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/publish"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/secrets"
	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/release/version"
)

func sprintf(format string, args ...any) string {
	if len(args) == 0 {
		return format
	}
	return fmt.Sprintf(format, args...)
}

// Forge defaults.
const (
	DefaultForgejoURL = "https://gt.plainskill.net"
	DefaultOwner      = "LibreLoom"
	DefaultRepoName   = "LibreServ"
)

// Config configures an App. Only Repo is required; every hook defaults to the
// real thing and exists so tests can run with fake parts and servers.
type Config struct {
	// Repo is the LibreServ checkout.
	Repo string
	// Engine runs builds (default: engine.New with Repo and CacheDir).
	Engine *engine.Engine
	// CacheDir is the host cache root (default ~/.cache/libreserv-release).
	CacheDir string
	// OutRoot is where dev builds go (default <Repo>/dist).
	OutRoot string

	// Secrets finds and proves secrets (default: a Manager over Repo, with
	// the engine's redactor, the OS keyring, and Prompter).
	Secrets *secrets.Manager
	// Prompter asks for missing secrets; nil means non-interactive.
	Prompter secrets.Prompter
	// ConfigDir is ~/.config/libreserv-release (secrets.json, the vault).
	ConfigDir string
	// Store replaces the store manager (tests).
	Store *secrets.StoreManager
	// NoKeyring never opens the OS keyring (pasted values cannot be remembered).
	NoKeyring bool

	// OnEvent receives progress events.
	OnEvent func(Event)

	// TestGate runs the named ./ci profiles before a cut and returns an error if
	// any fail, streaming their output to log. Nil skips the gate (tests).
	TestGate func(ctx context.Context, profiles []string, log func(line string)) error

	// Parts returns a unit's parts (default parts.For).
	Parts func(unit string) []engine.Part
	// Units lists the units "all" builds (default parts.Units).
	Units func() []string
	// FeedSpecs returns the unit's expected release files (default: the
	// parts table in internal/feed/README.md).
	FeedSpecs func(unit string) []FileSpec
	// VersionFiles maps unit -> VERSION file relative to Repo (default version.Units).
	VersionFiles map[string]string
	// DevVersion computes a dev version (default version.DevVersion).
	DevVersion func(ctx context.Context, repo, unit, ref string) (version.Version, error)

	// Signer and ForgeCreds replace the proven secrets (tests only: they
	// skip discovery and proving).
	Signer     publish.Signer
	ForgeCreds *secrets.ForgejoCreds

	// Forge settings (defaults: the real Forgejo).
	ForgejoURL string
	Owner      string
	RepoName   string
	// PushRemote and ForgeRemote override the git remotes a cut uses. Normally
	// the push remote is the branch's upstream and the forge remote is the one
	// whose URL points at ForgejoURL's host (they may be the same remote).
	PushRemote  string
	ForgeRemote string
	HTTP        *http.Client // feeds and Forgejo API calls: short timeout
	Transfer    *http.Client // registry uploads and downloads: no overall timeout, aborts on a stall

	// AuditFile is the release-audit marker a cut's preflight requires to
	// name HEAD (see CheckReleaseAudit). "" skips the check (tests); the
	// release command sets DefaultAuditFile.
	AuditFile string

	// StateDir holds resumable cut state (default publish.DefaultStateDir).
	StateDir    string
	PollEvery   time.Duration
	PollTimeout time.Duration
	Now         func() time.Time
}

// App is the orchestration layer. Safe for concurrent use.
type App struct {
	cfg  Config
	eng  *engine.Engine
	sec  *secrets.Manager
	emit *emitter

	store *secrets.StoreManager
}

// KeyringPassphraseSlot is the Question.Slot used to ask for the vault
// passphrase. Prompters must never offer to remember it.
const KeyringPassphraseSlot = "keyring-passphrase"

// New fills in defaults.
func New(cfg Config) (*App, error) {
	if cfg.Repo == "" {
		return nil, errors.New("app: no repository root")
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Parts == nil {
		cfg.Parts = parts.For
	}
	if cfg.Units == nil {
		cfg.Units = parts.Units
	}
	if cfg.FeedSpecs == nil {
		cfg.FeedSpecs = DefaultFileSpecs
	}
	if cfg.VersionFiles == nil {
		cfg.VersionFiles = version.Units
	}
	if cfg.DevVersion == nil {
		cfg.DevVersion = version.DevVersion
	}
	if cfg.ForgejoURL == "" {
		cfg.ForgejoURL = DefaultForgejoURL
	}
	if cfg.Owner == "" {
		cfg.Owner = DefaultOwner
	}
	if cfg.RepoName == "" {
		cfg.RepoName = DefaultRepoName
	}
	if cfg.HTTP == nil {
		cfg.HTTP = &http.Client{Timeout: 30 * time.Second}
		if cfg.Transfer == nil {
			cfg.Transfer = publish.NewTransferClient(publish.TransferOptions{})
		}
	}
	if cfg.Transfer == nil {
		cfg.Transfer = cfg.HTTP // a caller that brought its own client uses it for both
	}
	if cfg.OutRoot == "" {
		cfg.OutRoot = filepath.Join(cfg.Repo, "dist")
	}
	eng := cfg.Engine
	if eng == nil {
		var err error
		eng, err = engine.New(engine.Config{Repo: cfg.Repo, CacheDir: cfg.CacheDir})
		if err != nil {
			return nil, err
		}
	}
	cfg.CacheDir = eng.CacheDir()
	a := &App{cfg: cfg, eng: eng, emit: &emitter{fn: cfg.OnEvent, now: cfg.Now, redact: eng.Redactor.Redact}}
	a.sec = cfg.Secrets
	if a.sec == nil {
		o := secrets.Options{
			RepoRoot: cfg.Repo,
			Prompter: cfg.Prompter,
			Redactor: redactAdapter{eng.Redactor},
			CacheDir: cfg.CacheDir,
		}
		o.ConfigDir = cfg.ConfigDir
		sm := cfg.Store
		if sm == nil && !cfg.NoKeyring {
			so := secrets.StoreOptions{ConfigDir: cfg.ConfigDir, OnSecret: func(v string) { eng.Redactor.Add(v) }}
			if p := cfg.Prompter; p != nil {
				// A locked vault is unlocked through the prompter (the CLI
				// asks on the terminal; the TUI unlocks up front and refuses).
				so.Passphrase = func(prompt string) (string, error) {
					ans, err := p.Ask(context.Background(), secrets.Question{
						Slot: KeyringPassphraseSlot, Label: prompt, Secret: true})
					if err != nil {
						return "", err
					}
					if ans.Skip || ans.Value == "" {
						return "", errors.New("no passphrase given")
					}
					return ans.Value, nil
				}
			}
			sm = secrets.NewStoreManager(so)
		}
		if sm != nil {
			a.store = sm
			o.Store = sm
		}
		a.sec = secrets.New(o)
	}
	return a, nil
}

// Engine returns the build engine.
func (a *App) Engine() *engine.Engine { return a.eng }

// Store returns the secrets store manager (nil with NoKeyring or a custom
// Secrets manager): which store is active, unlock, switch, change passphrase.
func (a *App) Store() *secrets.StoreManager { return a.store }

// Secrets returns the secrets manager.
func (a *App) Secrets() *secrets.Manager { return a.sec }

// Repo is the checkout root.
func (a *App) Repo() string { return a.cfg.Repo }

// OutRoot is the dev build root (dist/).
func (a *App) OutRoot() string { return a.cfg.OutRoot }

// Units lists every unit that has parts, sorted.
func (a *App) Units() []string { return a.cfg.Units() }

// Redact scrubs known secret values from a string (for printing errors).
func (a *App) Redact(s string) string { return a.eng.Redactor.Redact(s) }

// redactAdapter lets the engine's variadic Redactor satisfy secrets.Redactor.
type redactAdapter struct{ r *engine.Redactor }

func (a redactAdapter) Add(s string) { a.r.Add(s) }

// ---- helpers shared by build, cut, verify

// signingID is the signing key a unit's releases use.
func signingID(unit string) secrets.ID {
	if unit == "sol" || unit == "sol-connect" {
		return secrets.SolSigning
	}
	// Every other unit now uses the PQ signer; no minisign product is requested.
	return ""
}

// pqUnit reports whether a unit uses Luna's PQ feed/key pair. `luna-connect`
// stays on the shared minisign deploy path until that server is replaced.
func pqUnit(unit string) bool {
	return unit == "luna" || unit == "luna-desktop" || unit == "luna-android" || unit == "luna-connect"
}

// PublicKeyFile is the keys/ file whose key pins a unit's signatures.
func PublicKeyFile(unit string) string {
	if pqUnit(unit) {
		return "luna-feed.pub"
	}
	return "sol.minisign.pub"
}

// PublicKey reads the pinned public key of a unit from keys/.
func (a *App) PublicKey(unit string) (publish.FeedKey, error) {
	p := filepath.Join(a.cfg.Repo, "keys", PublicKeyFile(unit))
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	if pqUnit(unit) {
		keys, err := feed.ParsePQPublicKeyFile(string(b))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", p, err)
		}
		return publish.PQKey{Keys: keys}, nil
	}
	var pub minisign.PublicKey
	// Sol's key files are minisign public keys: comment line + key.
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if err := pub.UnmarshalText([]byte(strings.TrimSpace(lines[len(lines)-1]))); err != nil {
		return nil, fmt.Errorf("%s: %w", p, err)
	}
	return publish.MinisignKey{Pub: pub}, nil
}

// lunaSigner is the PQ signer for Luna's own units. Tests use cfg.Signer. In
// production the key comes from the luna-feed-key secret (Proton Pass by
// default); LUNA_FEED_KEY pointing at a key file still works as an override
// for a machine without the Proton CLI. Either way the key must prove a test
// signature against keys/luna-feed.pub before anything is built.
func (a *App) lunaSigner(ctx context.Context) (publish.Signer, error) {
	if a.cfg.Signer != nil {
		return a.cfg.Signer, nil
	}
	var signer publish.PQSigner
	if path := strings.TrimSpace(os.Getenv("LUNA_FEED_KEY")); path != "" {
		s, err := publish.LoadPQSigner(path)
		if err != nil {
			return nil, fmt.Errorf("Luna signing key: %w", err)
		}
		signer = s
	} else {
		key, st := a.sec.LunaFeedKey(ctx)
		if st.State != secrets.Proven {
			return nil, errors.New("Luna signing key is not available: " + st.Summary)
		}
		signer = publish.PQSigner{Key: key}
	}
	pub, err := a.PublicKey("luna")
	if err != nil {
		return nil, err
	}
	keys, ok := pub.(publish.PQKey)
	if !ok {
		return nil, errors.New("keys/luna-feed.pub is not a PQ key file")
	}
	if err := signer.Prove(keys.Keys); err != nil {
		return nil, fmt.Errorf("Luna signing key: %w", err)
	}
	return signer, nil
}

// secretSigner adapts a proven secrets.Signer to publish.Signer.
type secretSigner struct{ s *secrets.Signer }

func (s secretSigner) Sign(msg []byte, comment string) ([]byte, error) {
	return s.s.SignWithComment(msg, comment)
}

func (s secretSigner) SignaturePath(base string) string { return base + ".minisig" }

func (a *App) unitKnown(unit string) error {
	for _, u := range a.cfg.Units() {
		if u == unit {
			return nil
		}
	}
	return fmt.Errorf("unknown unit %q (have %s)", unit, strings.Join(a.cfg.Units(), ", "))
}

func (a *App) feedURL(unit, channel string) string {
	return fmt.Sprintf("%s/%s/%s/raw/branch/feeds/%s/%s.json", strings.TrimRight(a.cfg.ForgejoURL, "/"),
		a.cfg.Owner, a.cfg.RepoName, unit, channel)
}

// FeedURL is where receivers read a unit's feed on the forge.
func (a *App) FeedURL(unit, channel string) string { return a.feedURL(unit, channel) }

func (a *App) registry(c *secrets.ForgejoCreds) (*publish.Registry, *publish.Forgejo) {
	tok := publish.StaticToken(c.Token)
	return &publish.Registry{BaseURL: a.cfg.ForgejoURL, Owner: a.cfg.Owner, Token: tok, HTTP: a.cfg.Transfer, Retries: 3, Backoff: 5 * time.Second},
		&publish.Forgejo{BaseURL: a.cfg.ForgejoURL, Owner: a.cfg.Owner, Repo: a.cfg.RepoName, Token: tok, HTTP: a.cfg.HTTP}
}
