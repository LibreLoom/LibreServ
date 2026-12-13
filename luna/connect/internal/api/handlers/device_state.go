package handlers

import (
	"database/sql"
	"errors"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

type accountDeviceState struct {
	accountID sql.NullString
	state     string
	authHash  string
	subdomain string
	tunnelID  string
}

// lockAccountDevice re-reads the owner, credential, and remote fields under the
// device lock. Callers never tear down or clear a newer account's tunnel using a
// snapshot captured before an unbind/revoke/re-pair.
func lockAccountDevice(tx *database.Tx, d Device, accountID string) (accountDeviceState, error) {
	var current accountDeviceState
	if err := database.LockDevice(tx, d.ID); err != nil {
		return current, err
	}
	if err := tx.QueryRow(`SELECT account_id, COALESCE(state,'unbound'), COALESCE(auth_token_hash,''),
       COALESCE(subdomain,''), COALESCE(tunnel_id,'') FROM devices WHERE id = ?`, d.ID).
		Scan(&current.accountID, &current.state, &current.authHash, &current.subdomain, &current.tunnelID); err != nil {
		return current, err
	}
	if !current.accountID.Valid || current.accountID.String == "" || current.accountID.String != accountID {
		return current, sql.ErrNoRows
	}
	if d.State != "" && current.state != d.State {
		return current, sql.ErrNoRows
	}
	if d.AuthTokenHash != "" && current.authHash != d.AuthTokenHash {
		return current, errInvalidDeviceCredential
	}
	return current, nil
}

func accountDeviceUpdateFence(d Device, accountID string) (string, []any) {
	query := ` WHERE id = ? AND account_id = ?`
	args := []any{d.ID, accountID}
	if d.State != "" {
		query += ` AND state = ?`
		args = append(args, d.State)
	}
	if d.AuthTokenHash != "" {
		query += ` AND auth_token_hash = ?`
		args = append(args, d.AuthTokenHash)
	}
	return query, args
}

// stampLunaUnlink records that a device left an account. Every identity of the
// device is unlinked together, and each keeps the name it had; a blank one takes
// the device's current name. The newest identity is the Luna as it was unlinked,
// so it takes the device's current name when there is one. The order matches
// ListLunas (created_at, then luna_id), so both pick the same identity.
func stampLunaUnlink(exec storageQueryExec, accountID, deviceID string, now int64) error {
	var deviceName string
	if err := exec.QueryRow(`SELECT COALESCE(name, '') FROM devices WHERE id = ?`, deviceID).Scan(&deviceName); err != nil {
		return err
	}
	var newestLunaID string
	err := exec.QueryRow(`SELECT luna_id FROM luna_ids WHERE account_id = ? AND device_id = ?
ORDER BY created_at DESC, luna_id DESC LIMIT 1`, accountID, deviceID).Scan(&newestLunaID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	// A past Luna keeps its stored name, but never stays nameless when the device has one.
	if _, err := exec.Exec(`UPDATE luna_ids SET unlinked_at = ?,
  name = CASE WHEN name = '' THEN ? ELSE name END
WHERE account_id = ? AND device_id = ?`, now, deviceName, accountID, deviceID); err != nil {
		return err
	}
	if deviceName == "" {
		return nil
	}
	_, err = exec.Exec(`UPDATE luna_ids SET name = ? WHERE account_id = ? AND luna_id = ?`,
		deviceName, accountID, newestLunaID)
	return err
}

// reloadDeviceForUnbind re-reads a device just before an unbind retry. A rolling
// credential refresh changes auth_token_hash, which the unbind fence compares,
// so a snapshot taken before the refresh no longer matches.
func reloadDeviceForUnbind(db *database.DB, deviceID, accountID string) (Device, bool, error) {
	var d Device
	var account sql.NullString
	var sub, tunnelID, name, state, hash sql.NullString
	err := db.QueryRow(`SELECT id, account_id, COALESCE(subdomain,''), COALESCE(tunnel_id,''),
 COALESCE(name,''), COALESCE(state,'unbound'), COALESCE(auth_token_hash,'')
 FROM devices WHERE id = ?`, deviceID).
		Scan(&d.ID, &account, &sub, &tunnelID, &name, &state, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, false, nil
	}
	if err != nil {
		return Device{}, false, err
	}
	if !account.Valid || account.String != accountID {
		return Device{}, false, nil
	}
	d.AccountID = account
	d.Subdomain = sub.String
	d.TunnelID = tunnelID.String
	d.Name = name.String
	d.State = state.String
	d.AuthTokenHash = hash.String
	return d, true, nil
}

// unbindDevice invalidates the rolling credential before tearing down remote
// access. The device token's hash stays on the device row, so the Luna can pair again.
func unbindDevice(deps Deps, d Device, accountID string) error {
	err := unbindDeviceOnce(deps, d, accountID)
	if !errors.Is(err, errInvalidDeviceCredential) {
		return err
	}
	// Luna refreshes its credential every five minutes, so the snapshot the
	// handler took can be one refresh old. Read the device again and retry the
	// transaction once instead of failing a legitimate disconnect.
	refreshed, found, reloadErr := reloadDeviceForUnbind(deps.DB, d.ID, accountID)
	if reloadErr != nil {
		return errors.Join(err, reloadErr)
	}
	if !found {
		return sql.ErrNoRows
	}
	return unbindDeviceOnce(deps, refreshed, accountID)
}

func unbindDeviceOnce(deps Deps, d Device, accountID string) error {
	providers.RefreshCloudflare()
	tx, err := deps.DB.Begin()
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	current, err := lockAccountDevice(tx, d, accountID)
	if err != nil {
		return err
	}
	if err := reserveDeviceDomains(tx, d.ID, accountID, current.subdomain); err != nil {
		return err
	}
	// Keep the name and unlink date on each identity before the device row loses
	// its name. The backups stay, so past Lunas keep the names they had.
	if err := stampLunaUnlink(tx, accountID, d.ID, time.Now().Unix()); err != nil {
		return err
	}
	// Keep the latest token hashes as non-authenticating tombstones so a retry
	// after a lost response can identify the unbound state. Re-pairing clears
	// them before issuing the next credential.
	fence, fenceArgs := accountDeviceUpdateFence(d, accountID)
	args := append([]any{"unbound", 0}, fenceArgs...)
	res, err := tx.Exec(`UPDATE devices SET state = ?, revoked = ?, account_id = NULL,
  subdomain = NULL, tunnel_id = NULL, tunnel_token = NULL, name = NULL,
  local_port = 8090, last_seen_at = NULL, last_public_ip = NULL, last_public_ip_at = NULL,
  auth_token_sealed = NULL, previous_auth_token_valid_until = NULL`+fence, args...)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return sql.ErrNoRows
	}
	if _, err := tx.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, d.ID); err != nil {
		return err
	}
	if err := clearLunaEntryAddressTx(tx, d.ID, time.Now().Unix()); err != nil {
		return err
	}
	// Keep the device fence through provider teardown. Re-pairing cannot publish
	// the same hostname while the old DNS deletion is still in flight.
	teardownDeviceRemoteFenced(deps, tx, d.ID, current.subdomain, current.tunnelID)
	if err := releaseDomainReservationForSub(tx, current.subdomain, d.ID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	return nil
}

// revokeDevice keeps the account link for account-authorized recovery, but
// immediately invalidates every usable credential and all remote access.
func revokeDevice(deps Deps, d Device, accountID string) error {
	providers.RefreshCloudflare()
	tx, err := deps.DB.Begin()
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	current, err := lockAccountDevice(tx, d, accountID)
	if err != nil {
		return err
	}
	if err := reserveDeviceDomains(tx, d.ID, accountID, current.subdomain); err != nil {
		return err
	}
	// Retain the latest hashes as tombstones so DeviceAuth can report the
	// revoked state to a credential that was valid before this transition.
	fence, fenceArgs := accountDeviceUpdateFence(d, accountID)
	args := append([]any{"revoked"}, fenceArgs...)
	res, err := tx.Exec(`UPDATE devices SET state = ?, revoked = 1,
  subdomain = NULL, tunnel_id = NULL, tunnel_token = NULL, name = NULL,
  local_port = 8090, last_seen_at = NULL, last_public_ip = NULL, last_public_ip_at = NULL,
  auth_token_sealed = NULL, previous_auth_token_valid_until = NULL`+fence, args...)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return sql.ErrNoRows
	}
	if _, err := tx.Exec(`DELETE FROM device_pairings WHERE device_id = ?`, d.ID); err != nil {
		return err
	}
	if err := clearLunaEntryAddressTx(tx, d.ID, time.Now().Unix()); err != nil {
		return err
	}
	teardownDeviceRemoteFenced(deps, tx, d.ID, current.subdomain, current.tunnelID)
	if err := releaseDomainReservationForSub(tx, current.subdomain, d.ID); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	return nil
}
