package feed

import (
	"crypto/mldsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"github.com/cloudflare/circl/sign/slhdsa"
)

// PQEnvelopeVersion is the wire version of the PQ signature envelope.
const PQEnvelopeVersion = 1

// PQAlgorithm names the exact pair in every envelope. A future pair gets a
// new name; receivers never infer it from key sizes.
const PQAlgorithm = "ml-dsa-65+slh-dsa-sha2-256s"

// PQDomain is prepended to the exact feed bytes before either signature.
// SLH-DSA has no native context string, so one prefix is used for both halves
// and a feed signature cannot be replayed into another protocol.
const PQDomain = "luna-feed-v1\x00"

// PQPrivateKey is the on-disk secret. Seeds are base64; the file is written
// with mode 0600 and never leaves the release owner's machine.
type PQPrivateKey struct {
	KeyID  string `json:"key_id"`
	MLDSA  string `json:"ml_dsa"`  // 32-byte ML-DSA-65 seed
	SLHDSA string `json:"slh_dsa"` // serialized SLH-DSA-SHA2-256s private key
}

// PQPublicKey is one trusted key in keys/luna-feed.pub.
type PQPublicKey struct {
	KeyID  string `json:"key_id"`
	MLDSA  string `json:"ml_dsa"`  // 1952-byte ML-DSA-65 public key
	SLHDSA string `json:"slh_dsa"` // 64-byte SLH-DSA-SHA2-256s public key
}

// PQPublicKeyFile is the keys/luna-feed.pub shape. A list lets a release
// introduce the next key while the old one still verifies.
type PQPublicKeyFile struct {
	Version int           `json:"v"`
	Keys    []PQPublicKey `json:"keys"`
}

// PQEnvelope is the sidecar next to a feed. Both signatures cover
// PQDomain + the exact feed bytes.
type PQEnvelope struct {
	Version   int    `json:"v"`
	Algorithm string `json:"alg"`
	KeyID     string `json:"key_id"`
	MLDSA     string `json:"ml_dsa"`  // base64 ML-DSA-65 signature
	SLHDSA    string `json:"slh_dsa"` // base64 SLH-DSA-SHA2-256s signature
}

// KeyIDFor derives the stable public identity from both public keys.
func KeyIDFor(mlDSA, slhDSA []byte) string {
	h := sha256.New()
	h.Write(mlDSA)
	h.Write(slhDSA)
	return hex.EncodeToString(h.Sum(nil)[:8])
}

func pqMessage(feedBytes []byte) []byte {
	m := make([]byte, 0, len(PQDomain)+len(feedBytes))
	m = append(m, PQDomain...)
	m = append(m, feedBytes...)
	return m
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func unb64(s string) ([]byte, error) {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, fmt.Errorf("base64 key material: %w", err)
	}
	return b, nil
}

// GeneratePQKey makes a fresh release key pair. The caller stores the secret
// outside the repo and commits only the public half.
func GeneratePQKey() (PQPrivateKey, PQPublicKey, error) {
	return GeneratePQKeyFrom(rand.Reader)
}

// GeneratePQKeyFrom is the deterministic form used by the fixture generator.
func GeneratePQKeyFrom(rng io.Reader) (PQPrivateKey, PQPublicKey, error) {
	mlSeed := make([]byte, 32)
	if _, err := io.ReadFull(rng, mlSeed); err != nil {
		return PQPrivateKey{}, PQPublicKey{}, err
	}
	mlPriv, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), mlSeed)
	if err != nil {
		return PQPrivateKey{}, PQPublicKey{}, err
	}
	slhPub, slhPriv, err := slhdsa.GenerateKey(rng, slhdsa.SHA2_256s)
	if err != nil {
		return PQPrivateKey{}, PQPublicKey{}, err
	}
	slhPrivBytes, err := slhPriv.MarshalBinary()
	if err != nil {
		return PQPrivateKey{}, PQPublicKey{}, err
	}
	slhPubBytes, err := slhPub.MarshalBinary()
	if err != nil {
		return PQPrivateKey{}, PQPublicKey{}, err
	}
	mlPub := mlPriv.PublicKey().Bytes()
	id := KeyIDFor(mlPub, slhPubBytes)
	priv := PQPrivateKey{KeyID: id, MLDSA: b64(mlSeed), SLHDSA: b64(slhPrivBytes)}
	pub := PQPublicKey{KeyID: id, MLDSA: b64(mlPub), SLHDSA: b64(slhPubBytes)}
	return priv, pub, nil
}

// ParsePQPrivateKey reads the secret JSON and checks that its key id still
// matches its key material. Callers that need the key in hand use this.
func ParsePQPrivateKey(b []byte) (PQPrivateKey, error) {
	var key PQPrivateKey
	if err := json.Unmarshal(b, &key); err != nil {
		return key, fmt.Errorf("private key: %w", err)
	}
	if _, err := PublicFromPrivate(key); err != nil {
		return key, err
	}
	return key, nil
}

// PublicFromPrivate recovers the public half and checks that the stored key
// id still matches it.
func PublicFromPrivate(priv PQPrivateKey) (PQPublicKey, error) {
	mlSeed, err := unb64(priv.MLDSA)
	if err != nil {
		return PQPublicKey{}, err
	}
	mlPriv, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), mlSeed)
	if err != nil {
		return PQPublicKey{}, fmt.Errorf("ML-DSA seed: %w", err)
	}
	slhPrivBytes, err := unb64(priv.SLHDSA)
	if err != nil {
		return PQPublicKey{}, err
	}
	slhPriv := slhdsa.PrivateKey{ID: slhdsa.SHA2_256s}
	if err := slhPriv.UnmarshalBinary(slhPrivBytes); err != nil {
		return PQPublicKey{}, fmt.Errorf("SLH-DSA private key: %w", err)
	}
	slhPub := slhPriv.PublicKey()
	slhPubBytes, err := slhPub.MarshalBinary()
	if err != nil {
		return PQPublicKey{}, err
	}
	mlPub := mlPriv.PublicKey().Bytes()
	if got := KeyIDFor(mlPub, slhPubBytes); got != priv.KeyID {
		return PQPublicKey{}, fmt.Errorf("key id %s does not match the key material (%s)", priv.KeyID, got)
	}
	return PQPublicKey{KeyID: priv.KeyID, MLDSA: b64(mlPub), SLHDSA: b64(slhPubBytes)}, nil
}

func pqPrivateParts(priv PQPrivateKey) (*mldsa.PrivateKey, *slhdsa.PrivateKey, error) {
	if _, err := PublicFromPrivate(priv); err != nil {
		return nil, nil, err
	}
	mlSeed, err := unb64(priv.MLDSA)
	if err != nil {
		return nil, nil, err
	}
	mlPriv, err := mldsa.NewPrivateKey(mldsa.MLDSA65(), mlSeed)
	if err != nil {
		return nil, nil, err
	}
	slhPrivBytes, err := unb64(priv.SLHDSA)
	if err != nil {
		return nil, nil, err
	}
	slhPriv := &slhdsa.PrivateKey{ID: slhdsa.SHA2_256s}
	if err := slhPriv.UnmarshalBinary(slhPrivBytes); err != nil {
		return nil, nil, err
	}
	return mlPriv, slhPriv, nil
}

func pqEnvelope(priv PQPrivateKey, mlSig, slhSig []byte) ([]byte, error) {
	return json.MarshalIndent(PQEnvelope{
		Version:   PQEnvelopeVersion,
		Algorithm: PQAlgorithm,
		KeyID:     priv.KeyID,
		MLDSA:     b64(mlSig),
		SLHDSA:    b64(slhSig),
	}, "", "  ")
}

// SignPQ signs the exact feed bytes and returns the JSON envelope. Both
// algorithms use their randomized (hedged) signing mode.
func SignPQ(priv PQPrivateKey, feedBytes []byte) ([]byte, error) {
	mlPriv, slhPriv, err := pqPrivateParts(priv)
	if err != nil {
		return nil, err
	}
	msg := pqMessage(feedBytes)
	mlSig, err := mlPriv.Sign(rand.Reader, msg, &mldsa.Options{})
	if err != nil {
		return nil, fmt.Errorf("ML-DSA sign: %w", err)
	}
	slhSig, err := slhdsa.SignRandomized(slhPriv, rand.Reader, slhdsa.NewMessage(msg), nil)
	if err != nil {
		return nil, fmt.Errorf("SLH-DSA sign: %w", err)
	}
	return pqEnvelope(priv, mlSig, slhSig)
}

// SignPQDeterministic is for reproducible fixtures only.
func SignPQDeterministic(priv PQPrivateKey, feedBytes []byte) ([]byte, error) {
	mlPriv, slhPriv, err := pqPrivateParts(priv)
	if err != nil {
		return nil, err
	}
	msg := pqMessage(feedBytes)
	mlSig, err := mlPriv.SignDeterministic(msg, &mldsa.Options{})
	if err != nil {
		return nil, fmt.Errorf("ML-DSA sign: %w", err)
	}
	slhSig, err := slhdsa.SignDeterministic(slhPriv, slhdsa.NewMessage(msg), nil)
	if err != nil {
		return nil, fmt.Errorf("SLH-DSA sign: %w", err)
	}
	return pqEnvelope(priv, mlSig, slhSig)
}

// ProvePQ signs a fresh nonce and verifies it with the trusted keys. It is the
// key-pair check before a cut: a secret that does not match keys/luna-feed.pub
// fails here instead of publishing a feed no receiver accepts.
func ProvePQ(priv PQPrivateKey, pubs []PQPublicKey) error {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return fmt.Errorf("preflight nonce: %w", err)
	}
	msg := append([]byte("lunafeed preflight "), nonce...)
	sig, err := SignPQ(priv, msg)
	if err != nil {
		return fmt.Errorf("preflight signature: %w", err)
	}
	if err := VerifyPQ(pubs, msg, sig); err != nil {
		return fmt.Errorf("a test signature did not verify against keys/luna-feed.pub: %w", err)
	}
	return nil
}

// VerifyPQ checks both signatures over the exact feed bytes. A key id that is
// not in the public file is a failure, not a reason to try another key.
func VerifyPQ(pubs []PQPublicKey, feedBytes, envelope []byte) error {
	var env PQEnvelope
	if err := json.Unmarshal(envelope, &env); err != nil {
		return fmt.Errorf("signature envelope: %w", err)
	}
	if env.Version != PQEnvelopeVersion {
		return fmt.Errorf("unknown signature envelope version %d", env.Version)
	}
	if env.Algorithm != PQAlgorithm {
		return fmt.Errorf("unsupported signature algorithm %q", env.Algorithm)
	}
	var key *PQPublicKey
	for i := range pubs {
		if pubs[i].KeyID == env.KeyID {
			key = &pubs[i]
			break
		}
	}
	if key == nil {
		return fmt.Errorf("signature key %q is not trusted", env.KeyID)
	}
	mlPubBytes, err := unb64(key.MLDSA)
	if err != nil {
		return err
	}
	slhPubBytes, err := unb64(key.SLHDSA)
	if err != nil {
		return err
	}
	if got := KeyIDFor(mlPubBytes, slhPubBytes); got != key.KeyID {
		return fmt.Errorf("trusted key %q does not match its key material", key.KeyID)
	}
	mlSig, err := unb64(env.MLDSA)
	if err != nil {
		return err
	}
	slhSig, err := unb64(env.SLHDSA)
	if err != nil {
		return err
	}
	mlPub, err := mldsa.NewPublicKey(mldsa.MLDSA65(), mlPubBytes)
	if err != nil {
		return fmt.Errorf("ML-DSA public key: %w", err)
	}
	slhPub := slhdsa.PublicKey{ID: slhdsa.SHA2_256s}
	if err := slhPub.UnmarshalBinary(slhPubBytes); err != nil {
		return fmt.Errorf("SLH-DSA public key: %w", err)
	}
	msg := pqMessage(feedBytes)
	if err := mldsa.Verify(mlPub, msg, mlSig, &mldsa.Options{}); err != nil {
		return errors.New("ML-DSA signature does not verify")
	}
	if !slhdsa.Verify(&slhPub, slhdsa.NewMessage(msg), slhSig, nil) {
		return errors.New("SLH-DSA signature does not verify")
	}
	return nil
}

// ParsePQPublicKeyFile reads keys/luna-feed.pub text.
func ParsePQPublicKeyFile(text string) ([]PQPublicKey, error) {
	var f PQPublicKeyFile
	if err := json.Unmarshal([]byte(text), &f); err != nil {
		return nil, fmt.Errorf("public key file: %w", err)
	}
	if f.Version != 1 || len(f.Keys) == 0 {
		return nil, errors.New("public key file has no version 1 keys")
	}
	for _, k := range f.Keys {
		ml, err := unb64(k.MLDSA)
		if err != nil {
			return nil, err
		}
		slh, err := unb64(k.SLHDSA)
		if err != nil {
			return nil, err
		}
		if got := KeyIDFor(ml, slh); got != k.KeyID {
			return nil, fmt.Errorf("key %q does not match its key material", k.KeyID)
		}
	}
	return f.Keys, nil
}
