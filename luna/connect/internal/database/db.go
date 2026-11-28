package database

import "fmt"

// Migrate creates the schema. Connect is in early development with no data to
// preserve, so the schema is rewritten in place rather than migrated.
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
	if _, err := db.Exec(schema); err != nil {
		return fmt.Errorf("migrate %s schema: %w", name, err)
	}
	// Checked after the schema runs: a fresh database now has the columns, while
	// CREATE TABLE IF NOT EXISTS leaves an older luna_ids table exactly as it was.
	if err := rejectOldLunaIdentities(db); err != nil {
		return err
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
WHERE table_schema = current_schema() AND table_name = 'luna_ids' AND column_name IN ('name', 'unlinked_at')`).Scan(&identityColumns)
		if err == nil {
			err = db.QueryRow(`SELECT COUNT(*) FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'device_pairings' AND column_name = 'reopen'`).Scan(&pairingReopen)
		}
	} else {
		err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('luna_ids') WHERE name IN ('name', 'unlinked_at')`).Scan(&identityColumns)
		if err == nil {
			err = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('device_pairings') WHERE name = 'reopen'`).Scan(&pairingReopen)
		}
	}
	if err != nil {
		return fmt.Errorf("migrate: check schema columns: %w", err)
	}
	if identityColumns < 2 {
		return fmt.Errorf("migrate: this database has an old luna_ids table; start with a fresh database")
	}
	if pairingReopen < 1 {
		return fmt.Errorf("migrate: this database has an old device_pairings table; start with a fresh database")
	}
	return nil
}
