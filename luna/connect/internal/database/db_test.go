package database

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOpenAndMigrate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.db")
	db, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := Migrate(db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	// Idempotent on existing schema (ALTER TABLE duplicates ignored).
	if err := Migrate(db); err != nil {
		t.Fatalf("Migrate second: %v", err)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='accounts'`).Scan(&n); err != nil {
		t.Fatalf("query: %v", err)
	}
	if n != 1 {
		t.Fatalf("accounts table count = %d", n)
	}
}

func TestMigrateFreshDBInsertsUnboundDevice(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "fresh.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := Migrate(db); err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO devices (id, device_token_hash, kind, local_port, created_at)
VALUES ('dev1', 'hash1', 'diy', 8090, ?)`, time.Now().Unix())
	if err != nil {
		t.Fatalf("fresh unbound insert: %v", err)
	}
}

func TestMigrateAddsSealedTokenColumn(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "sealed.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Build the current schema with one column missing, like a database from
	// before Connect kept the sealed token copy.
	old := strings.Replace(schemaSQLite, "\n  device_token_sealed TEXT,", "", 1)
	if _, err := db.Exec(old); err != nil {
		t.Fatalf("old schema: %v", err)
	}
	if err := Migrate(db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('devices') WHERE name = 'device_token_sealed'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("device_token_sealed column count = %d", n)
	}
}

func TestMigrateRenamesDeviceCodeColumns(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "rename.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Build the current schema with the discarded device-code column names,
	// like a database from before the device-token vocabulary.
	old := strings.NewReplacer(
		"device_token_hash", "code_hash",
		"device_token_hint", "code_hint",
		"device_token_sealed", "code_sealed",
	).Replace(schemaSQLite)
	if _, err := db.Exec(old); err != nil {
		t.Fatalf("old schema: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO devices (id, code_hash, code_hint, code_sealed, created_at)
VALUES ('dev1', 'hash1', '…ABCD', 'sealed1', ?)`, time.Now().Unix()); err != nil {
		t.Fatalf("old row: %v", err)
	}
	if err := Migrate(db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	var hash, hint, sealed string
	if err := db.QueryRow(`SELECT device_token_hash, device_token_hint, device_token_sealed
FROM devices WHERE id = 'dev1'`).Scan(&hash, &hint, &sealed); err != nil {
		t.Fatalf("renamed columns: %v", err)
	}
	if hash != "hash1" || hint != "…ABCD" || sealed != "sealed1" {
		t.Fatalf("renamed values = %q %q %q", hash, hint, sealed)
	}
	for _, column := range []string{"code_hash", "code_hint", "code_sealed"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('devices') WHERE name = ?`, column).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 0 {
			t.Fatalf("old column %s still present", column)
		}
	}
}

func TestMigrateRejectsOldDeviceModel(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "old.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE devices (id TEXT PRIMARY KEY, device_uid TEXT, device_token_hash TEXT)`); err != nil {
		t.Fatal(err)
	}
	err = Migrate(db)
	if err == nil || !strings.Contains(err.Error(), "old device model") {
		t.Fatalf("want old-device-model error, got %v", err)
	}
}

func TestMigrateRejectsOldPasswordAccountModel(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "old-accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, email_verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	err = Migrate(db)
	if err == nil || !strings.Contains(err.Error(), "old password account model") {
		t.Fatalf("want old-password-account error, got %v", err)
	}
}
