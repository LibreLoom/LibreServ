// Command lunafeed generates Luna release keys and signs or verifies a feed.
//
// It is deliberately small: the release tool and the OS end-to-end test both
// need the same PQ envelope, and neither should grow its own copy of it.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/term"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
)

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	var err error
	switch os.Args[1] {
	case "keygen":
		err = keygen(os.Args[2:])
	case "encrypt":
		err = encrypt(os.Args[2:])
	case "sign":
		err = sign(os.Args[2:])
	case "verify":
		err = verify(os.Args[2:])
	case "pub":
		err = pub(os.Args[2:])
	default:
		usage()
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "lunafeed:", err)
		os.Exit(1)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `usage:
  lunafeed keygen <dir> [name] [--encrypt] [--force]
                                          write <name>.key (0600) and <name>.pub
  lunafeed encrypt <key> [out]            encrypt a key file; asks for a passphrase twice
  lunafeed sign <key> <feed> [sig]        sign the exact feed bytes (default <feed>.pq)
  lunafeed verify <pub> <feed> [sig]      verify both signatures
  lunafeed pub <key>                      print the public half of a secret key`)
	os.Exit(2)
}

func keygen(args []string) error {
	force, encryptKey := false, false
	out := args[:0]
	for _, a := range args {
		switch a {
		case "--force":
			force = true
		case "--encrypt":
			encryptKey = true
		default:
			out = append(out, a)
		}
	}
	args = out
	if len(args) < 1 || len(args) > 2 {
		usage()
	}
	dir := args[0]
	name := "luna-feed"
	if len(args) == 2 {
		name = args[1]
	}
	priv, pub, err := feed.GeneratePQKey()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	keyPath := filepath.Join(dir, name+".key")
	pubPath := filepath.Join(dir, name+".pub")
	if !force {
		for _, p := range []string{keyPath, pubPath} {
			if _, err := os.Stat(p); err == nil {
				return fmt.Errorf("%s already exists; refusing to overwrite a signing key (pass --force only if you mean to replace it)", p)
			}
		}
	}
	var keyData []byte
	if encryptKey {
		pass, err := readNewPassphrase()
		if err != nil {
			return err
		}
		keyData, err = feed.EncryptPQKey(priv, pass)
		zero(pass)
		if err != nil {
			return err
		}
	} else {
		kb, err := json.MarshalIndent(priv, "", "  ")
		if err != nil {
			return err
		}
		keyData = append(kb, '\n')
	}
	pb, err := json.MarshalIndent(feed.PQPublicKeyFile{
		Version: 1,
		Keys:    []feed.PQPublicKey{pub},
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(keyPath, keyData, 0o600); err != nil {
		return err
	}
	if err := os.WriteFile(pubPath, append(pb, '\n'), 0o644); err != nil {
		return err
	}
	fmt.Printf("key %s\nsecret %s\npublic %s\n", pub.KeyID, keyPath, pubPath)
	if encryptKey {
		fmt.Fprintln(os.Stderr, "store the encrypted secret in Proton Pass (slot luna-feed-key), then delete the local copy; never commit it")
	} else {
		fmt.Fprintln(os.Stderr, "this secret is NOT encrypted; run `lunafeed encrypt` before storing it, then delete the local copy")
	}
	return nil
}

func loadKey(path string) (feed.PQPrivateKey, error) {
	var k feed.PQPrivateKey
	b, err := os.ReadFile(path)
	if err != nil {
		return k, err
	}
	if feed.IsEncryptedPQKey(b) {
		pass, err := readPassphrase("Release passphrase: ")
		if err != nil {
			return k, err
		}
		defer zero(pass)
		return feed.DecryptPQKey(b, pass)
	}
	if err := json.Unmarshal(b, &k); err != nil {
		return k, fmt.Errorf("%s: %w", path, err)
	}
	if _, err := feed.PublicFromPrivate(k); err != nil {
		return k, fmt.Errorf("%s: %w", path, err)
	}
	return k, nil
}

// encrypt converts a plaintext key file to the encrypted envelope.
func encrypt(args []string) error {
	if len(args) < 1 || len(args) > 2 {
		usage()
	}
	in := args[0]
	out := in + ".enc"
	if len(args) == 2 {
		out = args[1]
	}
	b, err := os.ReadFile(in)
	if err != nil {
		return err
	}
	key, err := feed.ParsePQPrivateKey(b)
	if err != nil {
		return fmt.Errorf("%s: %w", in, err)
	}
	if _, err := os.Stat(out); err == nil {
		return fmt.Errorf("%s already exists; refusing to overwrite it", out)
	}
	pass, err := readNewPassphrase()
	if err != nil {
		return err
	}
	enc, err := feed.EncryptPQKey(key, pass)
	zero(pass)
	if err != nil {
		return err
	}
	if err := os.WriteFile(out, enc, 0o600); err != nil {
		return err
	}
	fmt.Printf("encrypted %s -> %s\n", in, out)
	fmt.Fprintln(os.Stderr, "store the encrypted file in Proton Pass (slot luna-feed-key), then shred both local files")
	return nil
}

func readNewPassphrase() ([]byte, error) {
	first, err := readPassphrase("New release passphrase: ")
	if err != nil {
		return nil, err
	}
	second, err := readPassphrase("Repeat the passphrase: ")
	if err != nil {
		zero(first)
		return nil, err
	}
	if !bytes.Equal(first, second) {
		zero(first)
		zero(second)
		return nil, errors.New("the passphrases do not match")
	}
	zero(second)
	return first, nil
}

func readPassphrase(label string) ([]byte, error) {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return nil, errors.New("the passphrase can only be typed in a terminal")
	}
	fmt.Fprint(os.Stderr, label)
	p, err := term.ReadPassword(fd)
	fmt.Fprintln(os.Stderr)
	if err != nil {
		return nil, err
	}
	return p, nil
}

func zero(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

func sign(args []string) error {
	if len(args) < 2 || len(args) > 3 {
		usage()
	}
	key, err := loadKey(args[0])
	if err != nil {
		return err
	}
	feedBytes, err := os.ReadFile(args[1])
	if err != nil {
		return err
	}
	sig, err := feed.SignPQ(key, feedBytes)
	if err != nil {
		return err
	}
	out := args[1] + ".pq"
	if len(args) == 3 {
		out = args[2]
	}
	return os.WriteFile(out, append(sig, '\n'), 0o644)
}

func loadPubs(path string) ([]feed.PQPublicKey, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return feed.ParsePQPublicKeyFile(string(b))
}

func verify(args []string) error {
	if len(args) < 2 || len(args) > 3 {
		usage()
	}
	pubs, err := loadPubs(args[0])
	if err != nil {
		return err
	}
	feedBytes, err := os.ReadFile(args[1])
	if err != nil {
		return err
	}
	sigPath := args[1] + ".pq"
	if len(args) == 3 {
		sigPath = args[2]
	}
	sig, err := os.ReadFile(sigPath)
	if err != nil {
		return err
	}
	if err := feed.VerifyPQ(pubs, feedBytes, sig); err != nil {
		return err
	}
	fmt.Println("ok")
	return nil
}

func pub(args []string) error {
	if len(args) != 1 {
		usage()
	}
	key, err := loadKey(args[0])
	if err != nil {
		return err
	}
	p, err := feed.PublicFromPrivate(key)
	if err != nil {
		return err
	}
	b, err := json.MarshalIndent(feed.PQPublicKeyFile{Version: 1, Keys: []feed.PQPublicKey{p}}, "", "  ")
	if err != nil {
		return err
	}
	fmt.Println(string(b))
	return nil
}
