package publish

import (
	"os"
	"path/filepath"
	"testing"

	"gt.plainskill.net/LibreLoom/LibreServ/ci/internal/feed"
)

func TestPQSignerWritesAndVerifiesFeedAndSums(t *testing.T) {
	priv, pub, err := feed.GeneratePQKey()
	if err != nil {
		t.Fatal(err)
	}
	signer := PQSigner{Key: priv}
	key := PQKey{Keys: []feed.PQPublicKey{pub}}

	out := FeedOut{Channel: Stable, Feed: feed.Feed{
		Format: feed.Format, Unit: "luna", Channel: "stable", Version: "0.4.0",
		Published: "2026-10-12T14:03:00Z", Seq: 1,
		Parts: []feed.Part{{Name: "os", OS: "linux", Arch: "amd64", File: "os.img",
			Size: 1, SHA256: "aa", URLs: []string{"https://example.test/os.img"}}},
	}}
	files, err := SignFeeds([]FeedOut{out}, signer)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0].Path != "luna/stable.json" || files[1].Path != "luna/stable.json.pq" {
		t.Fatalf("files: %+v", files)
	}
	if got, err := ParseFeed(key, files[0].Data, files[1].Data); err != nil || got.Version != "0.4.0" {
		t.Fatalf("parse feed: %v %+v", err, got)
	}

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "os.img"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteSigned(dir, "luna", "0.4.0", signer); err != nil {
		t.Fatal(err)
	}
	sums, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS.txt"))
	if err != nil {
		t.Fatal(err)
	}
	sig, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS.txt.pq"))
	if err != nil {
		t.Fatal(err)
	}
	if !key.Verify(sums, sig) {
		t.Fatal("PQ signature over SHA256SUMS.txt did not verify")
	}
}
