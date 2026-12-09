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
	var reason string
	for _, f := range m.stored(ctx, SlotLunaFeedKey) {
		// Proton Pass is the only durable home for this key; ignore anything
		// an earlier version left in the keyring or vault.
		if strings.HasPrefix(f.Where, "keyring ") {
			continue
		}
		key, err := feed.ParsePQPrivateKey([]byte(f.Value))
		if err != nil {
			reason = err.Error()
			st.Candidates = append(st.Candidates, Candidate{Where: f.Where, Outcome: Unusable, Reason: err.Error()})
			continue
		}
		if err := feed.ProvePQ(key, pubs); err != nil {
			reason = err.Error()
			st.Candidates = append(st.Candidates, Candidate{Where: f.Where, Outcome: Rejected, Reason: err.Error()})
			continue
		}
		st.State = Proven
		st.Summary = "Signs as key " + key.KeyID + ", matching keys/luna-feed.pub."
		st.Candidates = append(st.Candidates, Candidate{Where: f.Where, Outcome: Used, Detail: "key ID " + key.KeyID})
		return &resolved{status: st, value: key}
	}
	if len(st.Candidates) == 0 {
		st.State = Missing
		st.Summary = "No Luna signing key found. Add the Proton Pass reference in Secrets."
		return &resolved{status: st}
	}
	st.State = Failed
	st.Summary = "The Luna signing key did not prove itself."
	if reason != "" {
		st.Summary += " " + reason
	}
	return &resolved{status: st}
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
