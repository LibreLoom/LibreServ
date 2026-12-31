package handlers

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/accounts"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/domainname"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

// purgeDeviceToken invalidates the Luna's credential, disconnects it from its
// account, tears down tunnel/DNS, and removes the device row. Offsite backup
// objects and archived bindings are kept for retention.
func purgeDeviceToken(deps Deps, deviceID string) error {
	var account sql.NullString
	var sub, tunnelID, name string
	err := deps.DB.QueryRow(`
SELECT account_id, COALESCE(subdomain, ''), COALESCE(tunnel_id, ''), COALESCE(name, '')
FROM devices WHERE id = ?`, deviceID).
		Scan(&account, &sub, &tunnelID, &name)
	if err == sql.ErrNoRows {
		return sql.ErrNoRows
	}
	if err != nil {
		return err
	}

	if account.Valid && account.String != "" {
		if err := unbindDevice(deps, Device{
			ID:        deviceID,
			AccountID: account,
			Subdomain: sub,
			TunnelID:  tunnelID,
			Name:      name,
		}, account.String); err != nil {
			return err
		}
	} else {
		teardownDeviceRemote(deps, sub, tunnelID)
	}

	// device_backup_buckets is deliberately NOT deleted: the "Backups stay"
	// contract keeps stored packs and records, and they are only reachable
	// through the recorded bucket name/id/keys (keyed by account and Luna id,
	// not by this device row). Dropping the mapping would orphan the paid
	// bucket and let EnsureDeviceBucket silently provision a new empty one.
	if _, err := deps.DB.Exec(`DELETE FROM devices WHERE id = ?`, deviceID); err != nil {
		return err
	}
	return nil
}

// unlinkDeviceFromAccount frees a Luna from its account and tears down its
// tunnel and address, but keeps its device token.
func unlinkDeviceFromAccount(deps Deps, deviceID string) error {
	var account sql.NullString
	var sub, tunnelID, name string
	err := deps.DB.QueryRow(`
SELECT account_id, COALESCE(subdomain, ''), COALESCE(tunnel_id, ''), COALESCE(name, '')
FROM devices WHERE id = ?`, deviceID).Scan(&account, &sub, &tunnelID, &name)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	return unbindDevice(deps, Device{ID: deviceID, AccountID: account, Subdomain: sub, TunnelID: tunnelID, Name: name}, account.String)
}

func teardownDeviceRemote(deps Deps, subdomain, tunnelID string) {
	providers.RefreshCloudflare()
	teardownDeviceRemoteWithConfig(deps, subdomain, tunnelID)
}

func teardownDeviceRemoteWithConfig(deps Deps, subdomain, tunnelID string) {
	cf := config.Cloudflare()
	if deps.Tunnel != nil && tunnelID != "" {
		if err := deps.Tunnel.DeleteTunnel(cf.AccountID, cf.APIToken, tunnelID); err != nil {
			slog.Error("tunnel delete failed; the orphan sweep will retry", "tunnel_id", tunnelID, "err", err)
		}
	}
	if deps.DNS != nil && subdomain != "" {
		host := domainname.Hostname(subdomain, config.C.Server.PublicZone)
		if err := deps.DNS.DeleteRecord(cf.APIToken, cf.ZoneID, host); err != nil {
			slog.Error("dns record delete failed", "host", host, "err", err)
		}
	}
}

// deleteCustomerAccount unlinks every Luna (their identities stay), clears
// sign-in sessions and billing metadata, deletes the account's offsite storage and
// removes the account row.
func deleteCustomerAccount(deps Deps, accountID string) error {
	var email string
	err := deps.DB.QueryRow(`SELECT email FROM accounts WHERE id = ?`, accountID).Scan(&email)
	if err == sql.ErrNoRows {
		return sql.ErrNoRows
	}
	if err != nil {
		return err
	}
	entries, err := entryIDsForAccount(deps.DB, accountID)
	if err != nil {
		return err
	}
	// Stop every entry's offsite backup bill first, charging the month so far:
	// once the account row is gone nothing would ever cancel them. Each
	// subscription ends FinalChargeDelay from now so Stripe has processed
	// this last usage report; Stripe then finalizes its final invoice by
	// itself. If Stripe can't be reached, nothing is deleted and the admin
	// can try again.
	scheduled := map[string]bool{}
	scheduleEntryFinal := func(entry lunaEntry) error {
		if entry.StripeSub == "" || scheduled[entry.StripeSub] {
			return nil
		}
		scheduled[entry.StripeSub] = true
		if _, _, ok := billing.ReportEntryUsage(deps.DB, entry.ID); !ok {
			slog.Warn("delete account: could not report this month's usage; the final bill uses the last hourly report", "account", accountID, "entry", entry.ID)
		}
		if _, err := billing.ScheduleFinalCharge(entry.StripeSub); err != nil {
			return fmt.Errorf("end offsite backup subscription: %w", err)
		}
		return nil
	}
	for _, entry := range entries {
		if err := scheduleEntryFinal(entry); err != nil {
			return err
		}
	}
	// A checkout completing during the loop above claims a subscription the
	// snapshot never saw. Re-read once and end those too, so no live Stripe
	// subscription is orphaned when the entry rows go.
	refreshed, err := entryIDsForAccount(deps.DB, accountID)
	if err != nil {
		return err
	}
	known := map[string]bool{}
	for _, entry := range entries {
		known[entry.ID] = true
	}
	for _, entry := range refreshed {
		if err := scheduleEntryFinal(entry); err != nil {
			return err
		}
		if !known[entry.ID] {
			entries = append(entries, entry)
		}
	}

	rows, err := deps.DB.Query(`SELECT id FROM devices WHERE account_id = ?`, accountID)
	if err != nil {
		return err
	}
	var deviceIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		deviceIDs = append(deviceIDs, id)
	}
	rows.Close()

	// A device identity belongs to the Luna, not the account: unlink each Luna
	// (tunnel, DNS, account link) but keep its device token.
	for _, id := range deviceIDs {
		if err := unlinkDeviceFromAccount(deps, id); err != nil {
			return err
		}
	}

	return accounts.PurgeStorageAnd(context.Background(), deps.DB, deps.Store, accountID, func(tx *database.Tx) error {
		if _, err := tx.Exec(`DELETE FROM sessions WHERE account_id = ?`, accountID); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM oss_payments WHERE account_id = ?`, accountID); err != nil {
			return err
		}
		for _, entry := range entries {
			if _, err := tx.Exec(`DELETE FROM billing_storage_samples WHERE entry_id = ?`, entry.ID); err != nil {
				return err
			}
			if _, err := tx.Exec(`DELETE FROM billing_period_egress WHERE entry_id = ?`, entry.ID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`DELETE FROM lunas WHERE account_id = ?`, accountID); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM accounts WHERE id = ?`, accountID)
		return err
	})
}
