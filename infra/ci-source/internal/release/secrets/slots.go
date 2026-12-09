package secrets

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// Slot names for remembered values (keyring / encrypted file / Proton Pass).
//
// Signing-key passwords have no slot on purpose: they are never remembered or
// read from anywhere. The release tool asks for one release passphrase in the
// terminal when a cut is about to sign (see Manager.Unlock).
const (
	SlotForgejoToken    = "forgejo-token"
	SlotLunaFeedKey     = "luna-feed-key"    // JSON text written by `lunafeed keygen`
	SlotAndroidKeystore = "android-keystore" // base64 of the keystore file
	SlotAndroidAlias    = "android-key-alias"
)

// ReleasePassphraseSlot is the Question.Slot of the release passphrase
// prompt. It is not a slot: prompters must never offer to remember it.
const ReleasePassphraseSlot = "release-passphrase"

// SlotKey is the slot for a pasted secret key (text) of a signing product.
// The key stays encrypted with its passphrase.
func SlotKey(id ID) string { return "minisign-key:" + string(id) }

// oldPasswordSlots are where earlier versions remembered signing-key
// passwords. Nothing reads them any more; they can only be forgotten.
var oldPasswordSlots = []string{
	"minisign-password",
	"minisign-password:" + string(SolSigning),
	"android-store-password",
	"android-key-password",
}

// ErrPasswordNotSaved is the refusal to remember a signing-key password.
var ErrPasswordNotSaved = errors.New("signing-key passwords are never saved; ./release asks for the release passphrase in the terminal when a cut is about to sign")

// IsOldPasswordSlot reports a slot where an earlier version kept a signing-key
// password.
func IsOldPasswordSlot(slot string) bool {
	for _, s := range oldPasswordSlots {
		if s == slot {
			return true
		}
	}
	return false
}

// OldPasswordOwner is the secret an old password slot belonged to.
func OldPasswordOwner(slot string) ID {
	switch slot {
	case "android-store-password", "android-key-password":
		return AndroidKeystore
	case "minisign-password:" + string(SolSigning):
		return SolSigning
	}
	return "" // the shared one: any signing key
}

// CanRemember reports whether a prompt's answer may be stored (the slot is a
// remember-able value, never a password or passphrase).
func CanRemember(slot string) bool {
	// Luna's PQ key lives in Proton Pass; never offer to keep it in the
	// keyring or vault.
	return validSlot(slot) && slot != SlotLunaFeedKey
}

func allSlots() []SlotInfo {
	out := []SlotInfo{
		{Slot: SlotForgejoToken, Label: "Forgejo token"},
		{Slot: SlotLunaFeedKey, Label: "Luna release signing key (PQ JSON)"},
		{Slot: SlotKey(SolSigning), Label: "Sol signing key (pasted text, encrypted)"},
		{Slot: SlotAndroidKeystore, Label: "Android keystore (base64)"},
		{Slot: SlotAndroidAlias, Label: "Android key alias"},
	}
	for _, p := range products {
		if p.ID == SolSigning {
			continue
		}
		out = append(out, SlotInfo{Slot: SlotKey(p.ID), Label: p.Label + " (pasted text, encrypted)"})
	}
	return out
}

func validSlot(s string) bool {
	for _, x := range allSlots() {
		if x.Slot == s {
			return true
		}
	}
	return false
}

// ValueSource is a pluggable place values can come from (Proton Pass).
// Lookup returns every value it has for the slot; (nil, nil) means none.
type ValueSource interface {
	Name() string
	Enabled() bool
	Lookup(ctx context.Context, slot string) ([]string, error)
}

// stored returns values for a slot from the Store and all enabled sources.
func (m *Manager) stored(ctx context.Context, slot string) []found {
	var out []found
	if m.opt.Store != nil {
		if v, err := m.opt.Store.Get(slot); err == nil && v != "" {
			m.redact(v)
			out = append(out, found{Where: "keyring " + slot, Value: v})
		}
	}
	for _, v := range m.session[slot] {
		m.redact(v)
		out = append(out, found{Where: "typed this session", Value: v})
	}
	srcs := m.opt.Sources
	if m.protonSv != nil {
		srcs = append(append([]ValueSource{}, srcs...), m.protonSv)
	}
	for _, s := range srcs {
		if !s.Enabled() {
			continue
		}
		vals, err := s.Lookup(ctx, slot)
		if err != nil {
			m.srcNotes = append(m.srcNotes, Candidate{Where: s.Name() + " " + slot, Outcome: Unusable, Reason: err.Error()})
			continue
		}
		for _, v := range vals {
			m.redact(v)
			out = append(out, found{Where: s.Name() + " " + slot, Value: v})
		}
	}
	return out
}

func shortHash(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:4])
}

func fullHash(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func normFingerprint(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.NewReplacer(":", "", " ", "").Replace(s)
	return strings.TrimPrefix(s, "sha256")
}

// SetValueOpt is SetValue with a choice: remember=false keeps the value in
// memory for this run only (nothing is written anywhere).
func (m *Manager) SetValueOpt(slot, value string, remember bool) error {
	if IsOldPasswordSlot(slot) || slot == ReleasePassphraseSlot {
		return ErrPasswordNotSaved
	}
	if remember {
		return m.SetValue(slot, value)
	}
	if !validSlot(slot) {
		return fmt.Errorf("unknown slot %q", slot)
	}
	if value == "" {
		return fmt.Errorf("empty value for %s", slot)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.redact(value)
	m.session[slot] = []string{value}
	m.invalidateLocked(false)
	return nil
}

// PasteKey takes a whole minisign secret key, as the file's text or just its
// base64 line, and uses it for the given signing secret. It returns how many
// characters it kept (the value is never echoed).
func (m *Manager) PasteKey(id ID, text string, remember bool) (int, error) {
	if _, ok := productOf(id); !ok {
		return 0, fmt.Errorf("%s is not a signing key", id)
	}
	key, err := normalizeKeyText(text)
	if err != nil {
		return 0, err
	}
	m.redact(strings.TrimSpace(strings.SplitN(key, "\n", 2)[1]))
	return len(key), m.SetValueOpt(SlotKey(id), key, remember)
}

// PasteKeystore takes an Android keystore as base64 text (whitespace and line
// breaks are ignored) and returns the size of the keystore in bytes.
func (m *Manager) PasteKeystore(b64 string, remember bool) (int, error) {
	data, err := decodeB64(b64)
	if err != nil || len(data) == 0 {
		return 0, errors.New("that is not base64 text; paste the keystore file encoded with base64")
	}
	if len(data) > maxKeystoreFileSize {
		return 0, errors.New("that is too big for a keystore")
	}
	clean := base64.StdEncoding.EncodeToString(data)
	return len(data), m.SetValueOpt(SlotAndroidKeystore, clean, remember)
}

// normalizeKeyText accepts a minisign secret key file's text (comment line
// included or not) or its bare base64 line, and returns the canonical text.
func normalizeKeyText(text string) (string, error) {
	var key string
	for _, l := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "untrusted comment:") {
			continue
		}
		key = strings.Join(strings.Fields(l), "")
	}
	if len(key) != 212 || !strings.HasPrefix(key, "RW") {
		return "", errors.New("that does not look like a minisign secret key (a line of 212 characters starting RW)")
	}
	return "untrusted comment: minisign secret key\n" + key + "\n", nil
}

// ProtonConfig returns the Proton Pass settings.
func (m *Manager) ProtonConfig() ProtonConfig { return m.loadConfig().Proton }

// SetProton saves the Proton Pass settings and uses them from now on.
func (m *Manager) SetProton(pc ProtonConfig) error {
	if err := pc.validate(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	c := m.loadConfig()
	c.Proton = pc
	if err := m.saveConfig(c); err != nil {
		return err
	}
	// After saving: the new source is built from the saved settings.
	m.invalidateLocked(false)
	return nil
}

// ProtonCheck tests every saved Proton Pass reference now and says which ones
// work. It reads values to prove they exist and keeps none of them.
func (m *Manager) ProtonCheck(ctx context.Context) []ProtonCheck {
	cfg := m.ProtonConfig()
	p := NewProton(cfg, m.opt.Run)
	res := p.Check(ctx)
	for _, c := range res {
		if c.Err == "" {
			vals, _ := p.Lookup(ctx, c.Slot)
			m.redact(vals...)
		}
	}
	return res
}
