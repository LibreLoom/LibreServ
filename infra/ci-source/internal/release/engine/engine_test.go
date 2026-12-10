package engine

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHashDir(t *testing.T) {
	d := t.TempDir()
	os.WriteFile(filepath.Join(d, "Containerfile"), []byte("FROM scratch\n"), 0o644)
	h1, err := HashDir(d)
	if err != nil || len(h1) != 12 {
		t.Fatal(h1, err)
	}
	h2, _ := HashDir(d)
	if h1 != h2 {
		t.Fatal("hash not stable")
	}
	os.WriteFile(filepath.Join(d, "extra.sh"), []byte("x"), 0o644)
	h3, _ := HashDir(d)
	if h3 == h1 {
		t.Fatal("added file must change hash")
	}
	os.Chmod(filepath.Join(d, "extra.sh"), 0o755)
	h4, _ := HashDir(d)
	if h4 == h3 {
		t.Fatal("exec bit must change hash")
	}
	os.WriteFile(filepath.Join(d, "Containerfile"), []byte("FROM scratch\n# x\n"), 0o644)
	h5, _ := HashDir(d)
	if h5 == h4 {
		t.Fatal("content change must change hash")
	}
}

func TestLoadImage(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "flat")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "Containerfile"), []byte("FROM scratch\n"), 0o644)
	os.WriteFile(filepath.Join(dir, RunOptsFile), []byte("# bwrap\n--security-opt seccomp=unconfined\n--security-opt label=disable\n\n"), 0o644)
	os.WriteFile(filepath.Join(dir, BuildMountsFile), []byte("# kernel tree\nkernel-build:/build\n\n"), 0o644)
	img, err := LoadImage(root, "flat")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(img.Ref(), "libreserv-release/flat:") {
		t.Fatal(img.Ref())
	}
	want := []string{"--security-opt", "seccomp=unconfined", "--security-opt", "label=disable"}
	if strings.Join(img.RunOpts, " ") != strings.Join(want, " ") {
		t.Fatalf("%v", img.RunOpts)
	}
	if strings.Join(img.BuildMounts, " ") != "kernel-build:/build" {
		t.Fatalf("%v", img.BuildMounts)
	}
	for _, bad := range []string{"/abs:/build", "../up:/build", "kernel-build:build", "kernel-build", ":/build"} {
		os.WriteFile(filepath.Join(dir, BuildMountsFile), []byte(bad+"\n"), 0o644)
		if _, err := LoadImage(root, "flat"); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	os.WriteFile(filepath.Join(dir, BuildMountsFile), []byte("kernel-build:/build\n"), 0o644)
	if _, err := LoadImage(root, "../x"); err == nil {
		t.Fatal("bad name accepted")
	}
	imgs, err := ListImages(root)
	if err != nil || len(imgs) != 1 {
		t.Fatal(imgs, err)
	}
}

func TestRunArgs(t *testing.T) {
	e, _ := New(Config{CacheDir: t.TempDir()})
	img := Image{Name: "go", Hash: "abc", RunOpts: []string{"--security-opt", "unmask=ALL"}}
	args := e.RunArgs(img, RunSpec{
		Name: "x", Image: "go", Cmd: []string{"go", "build"},
		Source: "/s", Out: "/o", Memory: "2g",
		Caches: GoCaches(), Env: map[string]string{"TOKEN": "s3cr3t-value", "A": "1"},
	}, "cname")
	line := strings.Join(args, " ")
	for _, want := range []string{"--rm", "--memory 2g", "-v /s:/src", "-v /o:/out",
		"-v " + VolumePrefix + "gomod:/go/pkg/mod", "-e A -e TOKEN", "unmask=ALL",
		"libreserv-release/go:abc go build", "label=disable"} {
		if !strings.Contains(line, want) {
			t.Errorf("missing %q in %s", want, line)
		}
	}
	if strings.Contains(line, "s3cr3t-value") {
		t.Fatal("env value leaked into argv")
	}
	if strings.Contains(line, "--privileged") {
		t.Fatal("never privileged")
	}
}

func TestBuildArgs(t *testing.T) {
	e, _ := New(Config{CacheDir: t.TempDir()})
	img := Image{Name: "luna-os", Hash: "abc", Dir: "/d", Context: "/d",
		BuildMounts: []string{"kernel-build:/build"}}
	args, err := e.buildArgs(img, BuildOpts{NoCache: true})
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Join(args, " ")
	host := filepath.Join(e.CacheDir(), "kernel-build")
	for _, want := range []string{"build --layers", "--tag " + img.Ref(), "--no-cache",
		"--volume " + host + ":/build", "label=disable"} {
		if !strings.Contains(line, want) {
			t.Errorf("missing %q in %s", want, line)
		}
	}
	if got := args[len(args)-1]; got != img.Context {
		t.Errorf("build context %q is not the last argument: %v", got, args)
	}
	if fi, err := os.Stat(host); err != nil || !fi.IsDir() {
		t.Fatalf("build mount source was not created: %v", err)
	}

	// No mounts, no extra flags.
	plain, err := e.buildArgs(Image{Name: "go", Hash: "abc", Dir: "/d", Context: "/d"}, BuildOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(plain, " "), "--volume") || strings.Contains(strings.Join(plain, " "), "label=disable") {
		t.Fatalf("unexpected options: %v", plain)
	}
}

func TestSplitLines(t *testing.T) {
	data := []byte("a\nb\r\nprogress 1%\rprogress 2%\rlast")
	var got []string
	for len(data) > 0 {
		adv, tok, _ := splitLines(data, true)
		got = append(got, string(tok))
		data = data[adv:]
	}
	want := "a|b|progress 1%|progress 2%|last"
	if strings.Join(got, "|") != want {
		t.Fatalf("%q", got)
	}
}

func gitRepo(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	repo := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-q", "-b", "main")
	os.MkdirAll(filepath.Join(repo, "sub/dir"), 0o755)
	os.WriteFile(filepath.Join(repo, "a.txt"), []byte("one\n"), 0o444) // read-only in git? mode is 644 in git
	os.WriteFile(filepath.Join(repo, "sub/dir/run.sh"), []byte("#!/bin/sh\n"), 0o755)
	os.Symlink("a.txt", filepath.Join(repo, "link"))
	run("add", ".")
	run("commit", "-q", "-m", "one")
	return repo
}

func TestExportSource(t *testing.T) {
	repo := gitRepo(t)
	cache := t.TempDir()
	ctx := context.Background()

	dir, sha, err := ExportSource(ctx, repo, "HEAD", cache)
	if err != nil {
		t.Fatal(err)
	}
	if len(sha) != 40 || dir != filepath.Join(cache, "src", sha) {
		t.Fatal(dir, sha)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "a.txt"))
	if string(b) != "one\n" {
		t.Fatal("content", string(b))
	}
	fi, _ := os.Stat(filepath.Join(dir, "sub/dir/run.sh"))
	if fi.Mode()&0o111 == 0 {
		t.Fatal("exec bit lost")
	}
	if l, err := os.Readlink(filepath.Join(dir, "link")); err != nil || l != "a.txt" {
		t.Fatal("symlink", l, err)
	}
	if _, err := os.Stat(filepath.Join(dir, ExportMarker)); err != nil {
		t.Fatal("marker missing")
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		t.Fatal("export must not contain .git")
	}

	// Reuse: a file added to the export survives a second call.
	os.WriteFile(filepath.Join(dir, "scratch"), []byte("x"), 0o644)
	dir2, _, err := ExportSource(ctx, repo, sha, cache)
	if err != nil || dir2 != dir {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "scratch")); err != nil {
		t.Fatal("complete export was not reused")
	}

	// Incomplete export (no marker) is redone.
	os.Remove(filepath.Join(dir, ExportMarker))
	if _, _, err := ExportSource(ctx, repo, sha, cache); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "scratch")); err == nil {
		t.Fatal("partial export was not replaced")
	}
	if _, err := os.Stat(filepath.Join(dir, ExportMarker)); err != nil {
		t.Fatal("marker missing after redo")
	}

	// Bad ref.
	if _, _, err := ExportSource(ctx, repo, "nope", cache); err == nil {
		t.Fatal("bad ref accepted")
	}
	// No temp dirs left behind.
	ents, _ := os.ReadDir(filepath.Join(cache, "src"))
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Fatal("temp dir left", e.Name())
		}
	}
}

func TestExtractTarRejectsEscape(t *testing.T) {
	var buf bytes.Buffer
	if err := writeTar(&buf, "../evil", "x"); err != nil {
		t.Fatal(err)
	}
	if err := extractTar(&buf, t.TempDir()); err == nil {
		t.Fatal("escape accepted")
	}
}

func TestRedactor(t *testing.T) {
	var r Redactor
	r.Add("abc", "", "longsecret", "long")
	if got := r.Redact("x abc y longsecret z"); got != "x abc y *** z" {
		t.Fatal(got)
	}
	var nilR *Redactor
	if nilR.Redact("q") != "q" {
		t.Fatal("nil redactor")
	}
}

// A new export keeps the mtime of files whose bytes did not change since the
// earlier export (so cargo does not rebuild them) and stamps changed files
// later.
func TestExportInheritsMtimes(t *testing.T) {
	repo := gitRepo(t)
	cache := t.TempDir()
	ctx := context.Background()
	run := func(args ...string) {
		t.Helper()
		if out, err := exec.Command("git", append([]string{"-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"}, args...)...).CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
	}
	d1, _, err := ExportSource(ctx, repo, "HEAD", cache)
	if err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-48 * time.Hour)
	os.Chtimes(filepath.Join(d1, "a.txt"), past, past)
	os.WriteFile(filepath.Join(repo, "b.txt"), []byte("new\n"), 0o644)
	run("add", "b.txt")
	run("commit", "-q", "-m", "two")
	d2, _, err := ExportSource(ctx, repo, "HEAD", cache)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(filepath.Join(d2, "a.txt")); !st.ModTime().Equal(past) {
		t.Errorf("unchanged a.txt has mtime %v, want %v", st.ModTime(), past)
	}
	if st, _ := os.Stat(filepath.Join(d2, "b.txt")); !st.ModTime().After(past.Add(time.Hour)) {
		t.Errorf("new b.txt has old mtime %v", st.ModTime())
	}
	// Changed bytes get a fresh mtime.
	// gitRepo made a.txt 0444; a non-root user can't rewrite it in place.
	os.Chmod(filepath.Join(repo, "a.txt"), 0o644)
	os.WriteFile(filepath.Join(repo, "a.txt"), []byte("two\n"), 0o644)
	run("commit", "-q", "-am", "three")
	d3, _, _ := ExportSource(ctx, repo, "HEAD", cache)
	if st, _ := os.Stat(filepath.Join(d3, "a.txt")); !st.ModTime().After(past.Add(time.Hour)) {
		t.Errorf("changed a.txt kept old mtime %v", st.ModTime())
	}
}

// A complete export that another process finished while ours was extracting
// must not be deleted by ours.
func TestExportDoesNotReplaceCompleteExport(t *testing.T) {
	repo := gitRepo(t)
	cache := t.TempDir()
	ctx := context.Background()
	sha, err := ResolveCommit(ctx, repo, "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(cache, "src", sha)
	beforeFinalize = func() {
		beforeFinalize = nil
		os.MkdirAll(dir, 0o755)
		os.WriteFile(filepath.Join(dir, "theirs"), []byte("x"), 0o644)
		os.WriteFile(filepath.Join(dir, ExportMarker), []byte(sha+"\n"), 0o644)
	}
	defer func() { beforeFinalize = nil }()
	got, _, err := ExportSource(ctx, repo, sha, cache)
	if err != nil || got != dir {
		t.Fatal(got, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "theirs")); err != nil {
		t.Fatal("a complete export finished by someone else was deleted")
	}
	ents, _ := os.ReadDir(filepath.Join(cache, "src"))
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Fatal("temp dir left", e.Name())
		}
	}
}

// Old .tmp-* leftovers go; exports beyond the newest KeepExports are pruned
// but the newest and the one just made stay.
func TestExportCleansUp(t *testing.T) {
	cache := t.TempDir()
	root := filepath.Join(cache, "src")
	os.MkdirAll(root, 0o755)
	old := time.Now().Add(-48 * time.Hour)
	stale := filepath.Join(root, ".tmp-abc-1")
	fresh := filepath.Join(root, ".tmp-abc-2")
	os.MkdirAll(stale, 0o755)
	os.MkdirAll(fresh, 0o755)
	os.Chtimes(stale, old, old)
	var dirs []string
	for i := 0; i < 5; i++ {
		d := filepath.Join(root, strings.Repeat(string(rune('a'+i)), 40))
		os.MkdirAll(d, 0o755)
		m := filepath.Join(d, ExportMarker)
		os.WriteFile(m, nil, 0o644)
		mt := old.Add(time.Duration(i) * time.Hour) // e is newest
		os.Chtimes(m, mt, mt)
		dirs = append(dirs, d)
	}
	defer func(k int, a time.Duration) { KeepExports, exportMinAge = k, a }(KeepExports, exportMinAge)
	KeepExports, exportMinAge = 2, time.Hour
	cleanExports(root, dirs[0]) // dirs[0] is "just exported": stays despite its age
	exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
	if exists(stale) || !exists(fresh) {
		t.Errorf("tmp cleanup: stale=%v fresh=%v", exists(stale), exists(fresh))
	}
	for i, want := range []bool{true, false, false, true, true} {
		if exists(dirs[i]) != want {
			t.Errorf("export %d exists=%v, want %v", i, exists(dirs[i]), want)
		}
	}
}

// An image may build from a context outside its own dir (luna-os builds from
// luna/os/build, which the Containerfile copies from). The context is hashed
// too, so an edited script inside it rebuilds the image.
func TestLoadImageContext(t *testing.T) {
	root := t.TempDir()
	src := filepath.Join(root, "src")
	os.MkdirAll(src, 0o755)
	os.WriteFile(filepath.Join(src, "Containerfile.os"), []byte("FROM scratch\nCOPY run.sh /run.sh\n"), 0o644)
	os.WriteFile(filepath.Join(src, "run.sh"), []byte("echo one\n"), 0o644)
	dir := filepath.Join(root, "images", "os")
	os.MkdirAll(dir, 0o755)
	if err := os.Symlink(filepath.Join(src, "Containerfile.os"), filepath.Join(dir, "Containerfile")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	// Comments and blank lines are for the reader: the path is the only
	// non-comment line, and a comment must not end up in the build context.
	os.WriteFile(filepath.Join(dir, ContextFile), []byte("# the source tree\n\n../../src\n"), 0o644)

	img, err := LoadImage(filepath.Join(root, "images"), "os")
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(img.Context) != filepath.Clean(src) {
		t.Fatalf("context %q, want %q", img.Context, src)
	}
	h1 := img.Hash
	os.WriteFile(filepath.Join(src, "run.sh"), []byte("echo two\n"), 0o644)
	img2, err := LoadImage(filepath.Join(root, "images"), "os")
	if err != nil {
		t.Fatal(err)
	}
	if img2.Hash == h1 {
		t.Fatal("a change in the context must change the image hash")
	}
	// No context file: the image dir is the context, and an absolute path in
	// the hash would make the tag depend on where the checkout lives.
	os.Remove(filepath.Join(dir, ContextFile))
	img3, err := LoadImage(filepath.Join(root, "images"), "os")
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(img3.Context) != filepath.Clean(dir) {
		t.Fatalf("context %q, want the image dir", img3.Context)
	}
	other := t.TempDir()
	if err := os.MkdirAll(filepath.Join(other, "images", "os"), 0o755); err != nil {
		t.Fatal(err)
	}
	os.Symlink(filepath.Join(src, "Containerfile.os"), filepath.Join(other, "images", "os", "Containerfile"))
	same, err := LoadImage(filepath.Join(other, "images"), "os")
	if err != nil {
		t.Fatal(err)
	}
	if same.Hash != img3.Hash {
		t.Fatalf("hash depends on the checkout path: %s vs %s", same.Hash, img3.Hash)
	}
	// A missing context is an error, not a silent fallback.
	os.WriteFile(filepath.Join(dir, ContextFile), []byte("no-such-dir\n"), 0o644)
	if _, err := LoadImage(filepath.Join(root, "images"), "os"); err == nil {
		t.Fatal("missing context accepted")
	}
}
