package publish

import (
	"encoding/json"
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

// LoadPQSigner reads the secret JSON written by `lunafeed keygen`.
func LoadPQSigner(path string) (PQSigner, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return PQSigner{}, err
	}
	var key feed.PQPrivateKey
	if err := json.Unmarshal(b, &key); err != nil {
		return PQSigner{}, fmt.Errorf("%s: %w", path, err)
	}
	if _, err := feed.PublicFromPrivate(key); err != nil {
		return PQSigner{}, fmt.Errorf("%s: %w", path, err)
	}
	return PQSigner{Key: key}, nil
}
