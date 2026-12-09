package secrets

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
)

// resolveLunaFeed finds and proves Luna's PQ release key. The value is the
// JSON text written by `lunafeed keygen`; it can come from Proton Pass, the
// keyring/vault, or a value typed this session. A key only counts once a test
// signature verifies with keys/luna-feed.pub, so a wrong or stale secret is
// rejected here instead of publishing a feed no receiver accepts.
func (m *Manager) resolveLunaFeed(ctx context.Context) *resolved {
	st := Status{ID: LunaFeedKey, Label: "Luna release signing key"}
	pubs, err := m.lunaFeedPubs()
	if err != nil {
		st.State = Missing
		st.Summary = "Cannot read keys/luna-feed.pub: " + err.Error()
		return &resolved{status: st}
	}

	// try opens the envelope with every release passphrase typed this run and
	// proves the result against the committed public keys.
	try := func(raw []byte) (feed.PQPrivateKey, bool) {
		for _, p := range m.passes {
			key, err := feed.DecryptPQKey(raw, p.Value)
			if err != nil {
				continue
			}
			if feed.ProvePQ(key, pubs) == nil {
				return key, true
			}
		}
		return feed.PQPrivateKey{}, false
	}

	proven := func(key feed.PQPrivateKey, where string) *resolved {
		st.State = Proven
		st.Summary = "Signs as key " + key.KeyID + ", matching keys/luna-feed.pub."
		st.Candidates = append(st.Candidates, Candidate{Where: where, Outcome: Used, Detail: "key ID " + key.KeyID})
		return &resolved{status: st, value: key}
	}

	var encrypted []found
	plain := 0
	for _, f := range m.stored(ctx, SlotLunaFeedKey) {
		// Proton Pass is the only durable home for this key; ignore anything
		// an earlier version left in the keyring or vault.
		if strings.HasPrefix(f.Where, "keyring ") {
			continue
		}
		raw := []byte(f.Value)
		if !feed.IsEncryptedPQKey(raw) {
			plain++
			st.Candidates = append(st.Candidates, Candidate{Where: f.Where, Outcome: Unusable,
				Reason: "the key is not encrypted; encrypt it with `lunafeed encrypt` and store the encrypted file"})
			continue
		}
		encrypted = append(encrypted, f)
		if key, ok := try(raw); ok {
			return proven(key, f.Where)
		}
	}

	if len(encrypted) > 0 {
		// A cut unlocks on purpose: ask for the release passphrase once, then
		// try the same value again.
		if !m.hasReleasePassphrase() && m.unlocking && m.opt.Prompter != nil {
			if m.askReleasePassphrase(ctx) {
				for _, f := range encrypted {
					if key, ok := try([]byte(f.Value)); ok {
						return proven(key, f.Where)
					}
				}
			}
		}
		failed := m.hasReleasePassphrase()
		for _, f := range encrypted {
			c := Candidate{Where: f.Where, Outcome: Unusable,
				Reason: "encrypted; the release passphrase opens it"}
			if failed {
				c.Outcome, c.Reason = Rejected, "the release passphrase did not open it"
			}
			st.Candidates = append(st.Candidates, c)
		}
		if failed {
			st.State = Failed
			st.Summary = "The release passphrase did not open the Luna signing key."
			return &resolved{status: st}
		}
		st.State = Locked
		st.NeedsPassword = true
		st.Summary = "The Luna signing key is encrypted. The release passphrase opens it when a cut starts."
		return &resolved{status: st}
	}
	if plain > 0 {
		st.State = Failed
		st.Summary = "The Luna signing key is not encrypted. Encrypt it with `lunafeed encrypt` and store the encrypted file."
		return &resolved{status: st}
	}
	st.State = Missing
	st.Summary = "No Luna signing key found. Add the Proton Pass reference in Secrets."
	return &resolved{status: st}
}

// hasReleasePassphrase reports whether the release passphrase was typed this
// run (and is therefore available to open the Luna key).
func (m *Manager) hasReleasePassphrase() bool {
	for _, p := range m.passes {
		if p.Where == "release passphrase" {
			return true
		}
	}
	return false
}

// lunaFeedPubs reads the committed trusted keys.
func (m *Manager) lunaFeedPubs() ([]feed.PQPublicKey, error) {
	p := filepath.Join(m.opt.RepoRoot, "keys", "luna-feed.pub")
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	pubs, err := feed.ParsePQPublicKeyFile(string(b))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", p, err)
	}
	return pubs, nil
}

// LunaFeedKey returns the proven PQ key, once proven.
func (m *Manager) LunaFeedKey(ctx context.Context) (feed.PQPrivateKey, Status) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.resolveLocked(ctx, LunaFeedKey)
	k, _ := r.value.(feed.PQPrivateKey)
	return k, r.status
}

// EncryptLunaKeyInProton is the one-time migration from the plaintext key to
// the encrypted envelope. It reads the attachment named by the luna-feed-key
// reference, asks for a new passphrase twice, stores the envelope in a new
// Proton Pass item, points the reference at it, and deletes the old item.
// The plaintext is never written to a durable file.
func (m *Manager) EncryptLunaKeyInProton(ctx context.Context) (string, error) {
	cfg := m.loadConfig()
	ref := cfg.Proton.Refs[SlotLunaFeedKey]
	if !IsPassRef(ref) {
		return "", errors.New("the luna-feed-key slot has no Proton Pass reference")
	}
	vault, item, name, ok := attachmentRef(ref)
	if !ok {
		return "", errors.New("the luna-feed-key reference must look like pass://Vault/Item/file:name")
	}
	p := m.protonSv
	if p == nil || !p.Enabled() {
		return "", errors.New("Proton Pass is not enabled")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.signIn(ctx); err != nil {
		return "", err
	}
	data, err := p.readAttachment(ctx, vault, item, name)
	if err != nil {
		return "", err
	}
	if feed.IsEncryptedPQKey(data) {
		return "", errors.New("the Luna signing key is already encrypted")
	}
	key, err := feed.ParsePQPrivateKey(data)
	if err != nil {
		return "", fmt.Errorf("the stored key: %w", err)
	}
	pubs, err := m.lunaFeedPubs()
	if err != nil {
		return "", err
	}
	if err := feed.ProvePQ(key, pubs); err != nil {
		return "", fmt.Errorf("the stored key does not match keys/luna-feed.pub: %w", err)
	}
	pass, err := m.askNewPassphrase(ctx)
	if err != nil {
		return "", err
	}
	enc, err := feed.EncryptPQKey(key, pass)
	if err != nil {
		wipeBytes(pass)
		return "", err
	}
	newTitle := item + " (encrypted)"
	note := "Encrypted post-quantum release signing key for every Luna unit. " +
		"The release passphrase opens it at cut time; it is never saved."
	if err := p.PutAttachment(ctx, vault, newTitle, note, name, enc); err != nil {
		wipeBytes(pass)
		return "", err
	}
	// Read the new attachment back and open it with the same passphrase, so a
	// bad upload never replaces the old item.
	back, err := p.ReadAttachment(ctx, vault, newTitle, name)
	if err != nil {
		wipeBytes(pass)
		return "", fmt.Errorf("stored the encrypted key in %q but could not read it back; the old item is untouched: %w", newTitle, err)
	}
	if !feed.IsEncryptedPQKey(back) {
		wipeBytes(pass)
		return "", fmt.Errorf("the attachment in %q is not encrypted; the old item is untouched", newTitle)
	}
	got, err := feed.DecryptPQKey(back, pass)
	wipeBytes(pass)
	if err != nil {
		return "", fmt.Errorf("the attachment in %q did not open with the passphrase; the old item is untouched: %w", newTitle, err)
	}
	if err := feed.ProvePQ(got, pubs); err != nil {
		return "", fmt.Errorf("the attachment in %q does not match keys/luna-feed.pub; the old item is untouched: %w", newTitle, err)
	}
	newRef := "pass://" + vault + "/" + newTitle + "/file:" + name
	cfg.Proton.Refs[SlotLunaFeedKey] = newRef
	if err := m.saveConfig(cfg); err != nil {
		return newRef, fmt.Errorf("stored the encrypted key in %q but could not update secrets.json: %w", newTitle, err)
	}
	if err := p.DeleteItem(ctx, vault, item); err != nil {
		return newRef, fmt.Errorf("switched to %q but could not delete the old item %q: %w", newTitle, item, err)
	}
	m.mu.Lock()
	m.invalidateLocked(false)
	m.mu.Unlock()
	return newRef, nil
}

// askNewPassphrase asks for a new release passphrase twice and returns the
// first copy (the second is wiped). It is used only for the one-time
// encryption migration; a cut still asks once.
func (m *Manager) askNewPassphrase(ctx context.Context) ([]byte, error) {
	if m.opt.Prompter == nil {
		return nil, errors.New("the passphrase can only be typed in a terminal")
	}
	ask := func(key, label string) ([]byte, error) {
		a, err := m.opt.Prompter.Ask(ctx, Question{
			Slot: ReleasePassphraseSlot, Key: key, Label: label,
			Hint:   "It opens Luna's signing key at cut time and is never saved.",
			Secret: true,
		})
		if err != nil {
			return nil, err
		}
		if a.Skip {
			return nil, errors.New("cancelled")
		}
		if a.Bytes != nil {
			return a.Bytes, nil
		}
		if a.Value == "" {
			return nil, errors.New("the passphrase is empty")
		}
		return []byte(a.Value), nil
	}
	first, err := ask("new-luna-key", "New release passphrase")
	if err != nil {
		return nil, err
	}
	second, err := ask("new-luna-key-repeat", "Repeat the passphrase")
	if err != nil {
		wipeBytes(first)
		return nil, err
	}
	if !bytes.Equal(first, second) {
		wipeBytes(first)
		wipeBytes(second)
		return nil, errors.New("the passphrases do not match")
	}
	wipeBytes(second)
	return first, nil
}
