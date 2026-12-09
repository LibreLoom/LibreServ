package publish

import (
	"fmt"
	"os"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
)

// PQSigner signs Luna's own feeds and checksum files with the ML-DSA-65 +
// SLH-DSA-SHA2-256s envelope.
type PQSigner struct{ Key feed.PQPrivateKey }

func (s PQSigner) Sign(msg []byte, _ string) ([]byte, error) {
	return feed.SignPQ(s.Key, msg)
}

func (s PQSigner) SignaturePath(base string) string { return base + ".pq" }

// PQKey verifies with one or more trusted Luna public keys.
type PQKey struct{ Keys []feed.PQPublicKey }

func (k PQKey) Verify(msg, sig []byte) bool { return feed.VerifyPQ(k.Keys, msg, sig) == nil }
func (k PQKey) SignatureExt() string        { return ".pq" }

// ParsePQSigner reads the secret JSON written by `lunafeed keygen`.
func ParsePQSigner(b []byte) (PQSigner, error) {
	key, err := feed.ParsePQPrivateKey(b)
	if err != nil {
		return PQSigner{}, err
	}
	return PQSigner{Key: key}, nil
}

// Prove checks the signer against the trusted public keys. A cut calls this
// before building so a secret that does not match keys/luna-feed.pub stops
// there instead of publishing a release no receiver accepts.
func (s PQSigner) Prove(pubs []feed.PQPublicKey) error {
	return feed.ProvePQ(s.Key, pubs)
}

// LoadPQSigner reads the secret JSON written by `lunafeed keygen`.
func LoadPQSigner(path string) (PQSigner, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return PQSigner{}, err
	}
	if feed.IsEncryptedPQKey(b) {
		return PQSigner{}, fmt.Errorf("%s is encrypted; store it in the luna-feed-key secret (Proton Pass) or open it with `lunafeed`", path)
	}
	s, err := ParsePQSigner(b)
	if err != nil {
		return PQSigner{}, fmt.Errorf("%s: %w", path, err)
	}
	return s, nil
}
