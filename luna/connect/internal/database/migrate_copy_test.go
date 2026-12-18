package database

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMigrateSQLiteToPostgresCopy(t *testing.T) {
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "src.db")
	dstPath := filepath.Join(dir, "dst.db")

	src, err := Open(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := Migrate(src); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	_, err = src.Exec(`INSERT INTO accounts (id, email, password_hash, created_at) VALUES ('acct1', 'a@b.co', 'hash', ?)`, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = src.Exec(`INSERT INTO devices (id, device_token_hash, kind, local_port, created_at) VALUES ('dev1', 'hash1', 'official', 8090, ?)`, now)
	if err != nil {
		t.Fatal(err)
	}

	dst, err := Open(dstPath)
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	if err := Migrate(dst); err != nil {
		t.Fatal(err)
	}

	// Reuse migration copy logic against two SQLite files (Postgres DSN not required in CI).
	if err := copyTablesForTest(src.DB, dst.DB); err != nil {
		t.Fatal(err)
	}

	var n int
	if err := dst.QueryRow(`SELECT COUNT(*) FROM accounts`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("accounts count=%d err=%v", n, err)
	}
	if err := dst.QueryRow(`SELECT COUNT(*) FROM devices`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("devices count=%d err=%v", n, err)
	}
}

// A source from an older schema is refused before any row is copied. Migrate
// only creates missing tables, so letting it through would drop names, unlink
// dates, or treat a reopen window as a fresh attempt.
func TestCheckMigrateSourceRejectsOldSchemas(t *testing.T) {
	const currentLunaIDs = `CREATE TABLE luna_ids (
  account_id TEXT NOT NULL, luna_id TEXT NOT NULL, device_id TEXT NOT NULL,
  entry_id TEXT,
  signing_public TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
  purge_after INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  unlinked_at INTEGER NOT NULL DEFAULT 0)`
	const currentPairings = `CREATE TABLE device_pairings (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, account_id TEXT NOT NULL,
  reopen INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`
	cases := []struct {
		name  string
		setup []string
		want  string
	}{
		{
			name: "old device model",
			setup: []string{
				`CREATE TABLE devices (id TEXT PRIMARY KEY, device_uid TEXT)`,
				currentLunaIDs,
				currentPairings,
			},
			want: "old device model",
		},
		{
			name: "luna_ids without name and unlink date",
			setup: []string{
				`CREATE TABLE devices (id TEXT PRIMARY KEY)`,
				`CREATE TABLE luna_ids (
  account_id TEXT NOT NULL, luna_id TEXT NOT NULL, device_id TEXT NOT NULL,
  signing_public TEXT NOT NULL DEFAULT '', purge_after INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL)`,
				currentPairings,
			},
			want: "old luna_ids table",
		},
		{
			name: "device_pairings without reopen",
			setup: []string{
				`CREATE TABLE devices (id TEXT PRIMARY KEY)`,
				currentLunaIDs,
				`CREATE TABLE device_pairings (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
			},
			want: "old device_pairings table",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			src, err := Open(filepath.Join(t.TempDir(), "old.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer src.Close()
			for _, stmt := range tc.setup {
				if _, err := src.Exec(stmt); err != nil {
					t.Fatal(err)
				}
			}
			err = checkMigrateSource(src)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("checkMigrateSource error=%v, want %q", err, tc.want)
			}
		})
	}

	src, err := Open(filepath.Join(t.TempDir(), "current.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := Migrate(src); err != nil {
		t.Fatal(err)
	}
	if err := checkMigrateSource(src); err != nil {
		t.Fatalf("current schema refused: %v", err)
	}
}
