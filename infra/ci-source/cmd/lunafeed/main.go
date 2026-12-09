// Command lunafeed generates Luna release keys and signs or verifies a feed.
//
// It is deliberately small: the release tool and the OS end-to-end test both
// need the same PQ envelope, and neither should grow its own copy of it.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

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
  lunafeed keygen <dir> [name] [--force]  write <name>.key (0600) and <name>.pub
  lunafeed sign <key> <feed> [sig]        sign the exact feed bytes (default <feed>.pq)
  lunafeed verify <pub> <feed> [sig]      verify both signatures
  lunafeed pub <key>                      print the public half of a secret key`)
	os.Exit(2)
}

func keygen(args []string) error {
	force := false
	out := args[:0]
	for _, a := range args {
		if a == "--force" {
			force = true
			continue
		}
		out = append(out, a)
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
	kb, err := json.MarshalIndent(priv, "", "  ")
	if err != nil {
		return err
	}
	pb, err := json.MarshalIndent(feed.PQPublicKeyFile{
		Version: 1,
		Keys:    []feed.PQPublicKey{pub},
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(keyPath, append(kb, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.WriteFile(pubPath, append(pb, '\n'), 0o644); err != nil {
		return err
	}
	fmt.Printf("key %s\nsecret %s\npublic %s\n", pub.KeyID, keyPath, pubPath)
	fmt.Fprintln(os.Stderr, "next: upload the secret to Proton Pass (slot luna-feed-key), then delete the local copy; never commit it")
	return nil
}

func loadKey(path string) (feed.PQPrivateKey, error) {
	var k feed.PQPrivateKey
	b, err := os.ReadFile(path)
	if err != nil {
		return k, err
	}
	if err := json.Unmarshal(b, &k); err != nil {
		return k, fmt.Errorf("%s: %w", path, err)
	}
	return k, nil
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
