package feed

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"golang.org/x/crypto/scrypt"
)

// PQKeyEnvelopeMagic starts an encrypted PQ secret. The plaintext JSON is
// never written to a store: Proton Pass holds this envelope, and the release
// passphrase (typed at cut time, never saved) opens it in memory.
const PQKeyEnvelopeMagic = "luna-feed-pq-key-v1\n"

const (
	pqKeySaltLen  = 16
	pqKeyNonceLen = 12
	pqKeyScryptN  = 1 << 15
	pqKeyScryptR  = 8
	pqKeyScryptP  = 1
	pqKeyLen      = 32
)

// ErrPQKeyPassphrase means the envelope did not open with that passphrase.
var ErrPQKeyPassphrase = errors.New("wrong passphrase")

// IsEncryptedPQKey reports whether b is an encrypted PQ key envelope.
func IsEncryptedPQKey(b []byte) bool {
	return bytes.HasPrefix(b, []byte(PQKeyEnvelopeMagic))
}

// EncryptPQKey seals the JSON secret with a passphrase (scrypt + AES-GCM).
func EncryptPQKey(key PQPrivateKey, passphrase []byte) ([]byte, error) {
	if len(passphrase) == 0 {
		return nil, errors.New("empty passphrase")
	}
	if _, err := PublicFromPrivate(key); err != nil {
		return nil, err
	}
	plain, err := json.MarshalIndent(key, "", "  ")
	if err != nil {
		return nil, err
	}
	plain = append(plain, '\n')
	defer zeroBytes(plain)
	salt := make([]byte, pqKeySaltLen)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, err
	}
	return sealPQKey(plain, passphrase, salt)
}

func sealPQKey(plain, passphrase, salt []byte) ([]byte, error) {
	dek, err := scrypt.Key(passphrase, salt, pqKeyScryptN, pqKeyScryptR, pqKeyScryptP, pqKeyLen)
	if err != nil {
		return nil, fmt.Errorf("key derivation: %w", err)
	}
	defer zeroBytes(dek)
	block, err := aes.NewCipher(dek)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(PQKeyEnvelopeMagic)+len(salt)+len(nonce)+len(plain)+aead.Overhead())
	out = append(out, PQKeyEnvelopeMagic...)
	out = append(out, salt...)
	out = append(out, nonce...)
	out = aead.Seal(out, nonce, plain, []byte(PQKeyEnvelopeMagic))
	return out, nil
}

// DecryptPQKey opens an envelope and checks the key id against its material.
func DecryptPQKey(b, passphrase []byte) (PQPrivateKey, error) {
	if !IsEncryptedPQKey(b) {
		return PQPrivateKey{}, errors.New("not an encrypted Luna key")
	}
	rest := b[len(PQKeyEnvelopeMagic):]
	if len(rest) < pqKeySaltLen+pqKeyNonceLen+16 {
		return PQPrivateKey{}, errors.New("encrypted Luna key is truncated")
	}
	salt := rest[:pqKeySaltLen]
	nonce := rest[pqKeySaltLen : pqKeySaltLen+pqKeyNonceLen]
	ct := rest[pqKeySaltLen+pqKeyNonceLen:]
	dek, err := scrypt.Key(passphrase, salt, pqKeyScryptN, pqKeyScryptR, pqKeyScryptP, pqKeyLen)
	if err != nil {
		return PQPrivateKey{}, fmt.Errorf("key derivation: %w", err)
	}
	defer zeroBytes(dek)
	block, err := aes.NewCipher(dek)
	if err != nil {
		return PQPrivateKey{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return PQPrivateKey{}, err
	}
	plain, err := aead.Open(nil, nonce, ct, []byte(PQKeyEnvelopeMagic))
	if err != nil {
		return PQPrivateKey{}, ErrPQKeyPassphrase
	}
	defer zeroBytes(plain)
	return ParsePQPrivateKey(plain)
}

func zeroBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
