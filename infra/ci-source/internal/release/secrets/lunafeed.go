package secrets

import (
	"context"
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
