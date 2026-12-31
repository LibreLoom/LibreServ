package database

import "fmt"

// Migrate creates the schema. Connect is in early development with no data to
// preserve, so the schema is rewritten in place rather than migrated. The one
// exception is the device-code to device-token column rename, which keeps the
// hash, hint, and sealed token already stored.
func Migrate(db *DB) error {
	if db == nil {
		return fmt.Errorf("migrate: nil db")
	}
	schema := schemaSQLite
	name := "sqlite"
	if db.driver == DriverPostgres {
		schema = schemaPostgres
		name = "postgres"
	}
	if err := rejectOldDeviceModel(db); err != nil {
		return err
	}
	// Customer accounts no longer have passwords. A table from before this
	// change kept a NOT NULL password_hash column and would reject every insert
	// of a passwordless account, so require a fresh database instead of
	// carrying stale hashes forward.
	if err := rejectOldAccountPasswords(db); err != nil {
		return err
	}
	// Checked before the schema runs: CREATE TABLE IF NOT EXISTS leaves an old
	// devices table alone, so its device-code column names would survive a
	// fresh CREATE. Rename them in place, sealed token included.
	if err := renameDeviceTokenColumns(db); err != nil {
		return err
	}
	// Checked before the schema runs: CREATE TABLE IF NOT EXISTS leaves an old
	// share_links table alone, and creating its new unique index could fail on
	// old rows before the shape is refused. A missing table counts as current.
	if err := rejectOldShareLinks(db); err != nil {
		return err
	}
	// Also before the schema runs: a database from before entries existed has
	// no lunas table (the schema would manufacture a current one and hide the
	// refusal) while its billing tables are still keyed by account.
	if err := rejectOldLunaBilling(db); err != nil {
		return err
	}
	if _, err := db.Exec(schema); err != nil {
		return fmt.Errorf("migrate %s schema: %w", name, err)
	}
	// CREATE TABLE IF NOT EXISTS leaves an existing devices table alone, so an
	// older database needs the sealed token column added in place.
	if err := ensureDeviceSealedColumn(db); err != nil {
		return err
	}
	// Checked after the schema runs: a fresh database now has the columns, while
	// CREATE TABLE IF NOT EXISTS leaves an older luna_ids table exactly as it was.
	if err := rejectOldLunaIdentities(db); err != nil {
		return err
	}
	if err := rejectOldSessionStepUp(db); err != nil {
		return err
	}
	return nil
}

// rejectOldAccountPasswords refuses a database whose accounts table still has
// the removed password_hash column. Connect is early-development software with
// no data to preserve, so passwordless accounts require a fresh database.
func rejectOldAccountPasswords(db *DB) error {
	exists, err := tableExists(db, "accounts")
	if err != nil {
		return fmt.Errorf("migrate: check accounts table: %w", err)
	}
	if !exists {
		return nil
	}
	present, err := tableColumnCount(db, "accounts", []string{"password_hash"})
	if err != nil {
		return fmt.Errorf("migrate: check accounts password column: %w", err)
	}
	if present > 0 {
		return fmt.Errorf("migrate: this database uses the old password account model; start with a fresh database")
	}
	return nil
}

// renameDeviceTokenColumns moves a database from the discarded device-code
// vocabulary to the current device-token names. SQLite and PostgreSQL both
// rename a column in place, so the hash, the hint, and the sealed token keep
// their data. A database that already uses the current names is untouched.
func renameDeviceTokenColumns(db *DB) error {
	renames := []struct{ from, to string }{
		{"code_hash", "device_token_hash"},
		{"code_hint", "device_token_hint"},
		{"code_sealed", "device_token_sealed"},
	}
	for _, rename := range renames {
		fromExists, err := deviceColumnExists(db, rename.from)
		if err != nil {
			return err
		}
		if !fromExists {
			continue
		}
		toExists, err := deviceColumnExists(db, rename.to)
		if err != nil {
			return err
		}
		if toExists {
			continue
		}
		if _, err := db.Exec(`ALTER TABLE devices RENAME COLUMN ` + rename.from + ` TO ` + rename.to); err != nil {
			return fmt.Errorf("migrate: rename devices.%s to %s: %w", rename.from, rename.to, err)
		}
	}
	return nil
}

// deviceColumnExists reports whether the devices table has the named column.
func deviceColumnExists(db *DB, column string) (bool, error) {
	var n int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'devices' AND column_name = ?`, column).Scan(&n)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('devices') WHERE name = ?`, column).Scan(&n)
	}
	if err != nil {
		return false, fmt.Errorf("migrate: check devices.%s: %w", column, err)
	}
	return n > 0, nil
}

// ensureDeviceSealedColumn adds the sealed copy of a device token to a devices
// table created before Connect kept one. A fresh database already has it.
func ensureDeviceSealedColumn(db *DB) error {
	exists, err := deviceColumnExists(db, "device_token_sealed")
	if err != nil {
		return err
	}
	if exists {
		return nil
	}
	if _, err := db.Exec(`ALTER TABLE devices ADD COLUMN device_token_sealed TEXT`); err != nil {
		return fmt.Errorf("migrate: add sealed token column: %w", err)
	}
	return nil
}

// rejectOldDeviceModel refuses a database from before device tokens replaced
// the public Device ID: its rows could be paired with the Device ID alone.
func rejectOldDeviceModel(db *DB) error {
	var n int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'devices' AND column_name = 'device_uid'`).Scan(&n)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('devices') WHERE name = 'device_uid'`).Scan(&n)
	}
	if err != nil {
		return fmt.Errorf("migrate: check device model: %w", err)
	}
	if n > 0 {
		return fmt.Errorf("migrate: this database uses the old device model; start with a fresh database")
	}
	return nil
}

// rejectOldLunaIdentities refuses a database whose tables came from before the
// current schema. Migrate only creates missing tables, so an old luna_ids table
// would lack the per-identity name and unlink date, and an old device_pairings
// table would lack the reopen marker; every listing or pairing close would then
// fail at runtime.
func rejectOldLunaIdentities(db *DB) error {
	var identityColumns, pairingReopen int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(DISTINCT column_name) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'luna_ids' AND column_name IN ('name', 'unlinked_at', 'entry_id')`).Scan(&identityColumns)
		if err == nil {
			err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'device_pairings' AND column_name = 'reopen'`).Scan(&pairingReopen)
		}
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('luna_ids') WHERE name IN ('name', 'unlinked_at', 'entry_id')`).Scan(&identityColumns)
		if err == nil {
			err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('device_pairings') WHERE name = 'reopen'`).Scan(&pairingReopen)
		}
	}
	if err != nil {
		return fmt.Errorf("migrate: check schema columns: %w", err)
	}
	if identityColumns < 3 {
		return fmt.Errorf("migrate: this database has an old luna_ids table; start with a fresh database")
	}
	if pairingReopen < 1 {
		return fmt.Errorf("migrate: this database has an old device_pairings table; start with a fresh database")
	}
	return nil
}

// rejectOldSessionStepUp refuses a sessions table from before step-up. The
// create-only schema cannot add its column, so every sign-in would fail on the
// first query that reads it.
func rejectOldSessionStepUp(db *DB) error {
	var columns int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'sessions' AND column_name = 'stepped_up_at'`).Scan(&columns)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'stepped_up_at'`).Scan(&columns)
	}
	if err != nil {
		return fmt.Errorf("migrate: check session step-up column: %w", err)
	}
	if columns < 1 {
		return fmt.Errorf("migrate: this database has an old sessions table; start with a fresh database")
	}
	return nil
}

// rejectOldLunaBilling refuses a database from before billing moved onto the
// Luna entry. CREATE TABLE IF NOT EXISTS leaves existing tables in their old
// shape, so every billing query would fail at runtime instead. It runs before
// the schema: a pre-entry database has no lunas table to refuse, and the
// schema run would manufacture a current one and hide the old billing tables.
// A missing table counts as current (the schema creates it below).
func rejectOldLunaBilling(db *DB) error {
	lunaBilling := []string{"stripe_customer_id", "stripe_subscription_id", "has_card", "billing_status", "backup_quota_bytes", "backup_purge_after", "purge_mail_day"}
	if exists, err := tableExists(db, "lunas"); err != nil {
		return fmt.Errorf("migrate: check lunas table: %w", err)
	} else if exists {
		present, err := tableColumnCount(db, "lunas", lunaBilling)
		if err != nil {
			return fmt.Errorf("migrate: check luna billing columns: %w", err)
		}
		if present < len(lunaBilling) {
			return fmt.Errorf("migrate: this database has an old lunas table; start with a fresh database")
		}
	}
	for _, table := range []string{"billing_storage_samples", "billing_period_egress", "oss_payments"} {
		exists, err := tableExists(db, table)
		if err != nil {
			return fmt.Errorf("migrate: check %s table: %w", table, err)
		}
		if !exists {
			continue
		}
		present, err := tableColumnCount(db, table, []string{"entry_id"})
		if err != nil {
			return fmt.Errorf("migrate: check %s columns: %w", table, err)
		}
		if present < 1 {
			return fmt.Errorf("migrate: this database has old billing tables; start with a fresh database")
		}
	}
	return nil
}

// tableExists reports whether a table is present, for reject checks that run
// before the schema creates missing tables.
func tableExists(db *DB, table string) (bool, error) {
	var n int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.tables
WHERE table_schema = current_schema() AND table_name = ?`, table).Scan(&n)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, table).Scan(&n)
	}
	return n > 0, err
}

// tableColumnCount counts how many of the named columns a table has. The
// names are internal constants, never user input.
func tableColumnCount(db *DB, table string, columns []string) (int, error) {
	inList := "'" + columns[0] + "'"
	for _, c := range columns[1:] {
		inList += ", '" + c + "'"
	}
	var n int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = ? AND column_name IN (`+inList+`)`, table).Scan(&n)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('` + table + `') WHERE name IN (` + inList + `)`).Scan(&n)
	}
	return n, err
}

// rejectOldShareLinks refuses a share_links table from before the per-Luna link.
// Its NOT NULL scope columns would make every new link fail.
func rejectOldShareLinks(db *DB) error {
	var columns int
	var err error
	if db.driver == DriverPostgres {
		err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'share_links' AND column_name = 'scope_kind'`).Scan(&columns)
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('share_links') WHERE name = 'scope_kind'`).Scan(&columns)
	}
	if err != nil {
		return fmt.Errorf("migrate: check share link columns: %w", err)
	}
	if columns > 0 {
		return fmt.Errorf("migrate: this database has an old share_links table; start with a fresh database")
	}
	return nil
}
