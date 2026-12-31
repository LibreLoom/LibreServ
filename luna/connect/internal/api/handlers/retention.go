package handlers

import (
	"context"
	"database/sql"
	"errors"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"log/slog"
	"strings"
	"time"

	"gt.plainskill.net/LibreLoom/LunaConnect/internal/accounts"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/billing"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/mail"
)

const backupRetentionDays = 30

var purgeWarningDays = []int{0, 3, 7, 14, 21, 27}

// scheduleBackupPurgeForEntry starts one entry's 30-day countdown, keeping
// an existing deadline when one is already running.
func scheduleBackupPurgeForEntry(db *database.DB, entryID string) int64 {
	if db == nil || entryID == "" {
		return 0
	}
	deadline := time.Now().Unix() + int64(backupRetentionDays)*86400
	// Compare-and-set: only a row with no deadline running gets one. A losing
	// race (or an unlock that just cleared the deadline) re-reads instead of
	// overwriting, so a deadline another caller set is never pushed out.
	res, err := db.Exec(`UPDATE lunas SET backup_purge_after = ?, purge_mail_day = -1
WHERE id = ? AND (backup_purge_after IS NULL OR backup_purge_after <= 0)`, deadline, entryID)
	if err != nil {
		slog.Error("schedule backup purge", "err", err)
		return deadline
	}
	if n, _ := res.RowsAffected(); n == 1 {
		return deadline
	}
	var existing sql.NullInt64
	_ = db.QueryRow(`SELECT backup_purge_after FROM lunas WHERE id = ?`, entryID).Scan(&existing)
	if existing.Valid && existing.Int64 > 0 {
		return existing.Int64
	}
	return deadline
}

// entryMailLabel names a Luna in mail copy: its display name, else its
// hostname, else a plain "this Luna".
func entryMailLabel(e lunaEntry) string {
	if strings.TrimSpace(e.Name) != "" {
		return e.Name
	}
	if e.Subdomain != "" {
		return e.Subdomain
	}
	return "this Luna"
}

// purgeMail is the warning for day of the 30-day countdown. paymentFailed is
// true while the countdown runs because a payment failed or waits for the
// bank's confirmation (the subscription still exists), not because payment
// was turned off. payURL is that unpaid bill's Stripe page, where the payment
// can be confirmed or paid with another card ("" when Stripe has none).
func purgeMail(day int, paymentFailed bool, payURL string, lunaLabel ...string) (subject, text string) {
	label := "this account"
	if len(lunaLabel) > 0 && strings.TrimSpace(lunaLabel[0]) != "" {
		label = lunaLabel[0]
	}
	if day >= backupRetentionDays {
		return "Your offsite backups were deleted",
			"The 30 days are over, so we deleted offsite backups for " + label + ". Your files on Luna are not affected."
	}
	left := backupRetentionDays - day
	if left < 1 {
		left = 1
	}
	days := "30 days"
	if left == 1 {
		days = "1 day"
	} else if day > 0 {
		days = itoa(left) + " days"
	}
	if paymentFailed {
		fix := "To keep them, update your card at link.com."
		if payURL != "" {
			fix = "To keep them, pay the bill. You can confirm it with your bank or use a different card: " + payURL
		}
		return "Your offsite backup payment didn't go through",
			"We delete offsite backups for " + label + " in " + days + ". " + fix + " You can also sign in at connect.luna.libreloom.org and download your files before then."
	}
	return "Make sure you have your files",
		"Payment for offsite backup is off for " + label + ". We delete its offsite backups in " + days + ". Sign in at connect.luna.libreloom.org and download your files before then."
}

func sendPurgeWarning(sender mail.Sender, email string, day int, deadline int64, paymentFailed bool, payURL string, lunaLabel ...string) {
	email = strings.TrimSpace(email)
	subject, text := purgeMail(day, paymentFailed, payURL, lunaLabel...)
	if sender == nil || email == "" {
		if email != "" {
			slog.Info("purge warning (no mailer)", "day", day, "deadline", deadline, "subject", subject)
		}
		return
	}
	if err := sender.Send(email, subject, text); err != nil {
		slog.Warn("purge warning mail failed", "err", err)
	}
}

func markAndSendPurgeWarning(deps Deps, entry lunaEntry, email string, day int, deadline int64) {
	if entry.ID == "" {
		return
	}
	var last sql.NullInt64
	var status, sub string
	var currentDeadline sql.NullInt64
	_ = deps.DB.QueryRow(`SELECT purge_mail_day, COALESCE(billing_status, ''), COALESCE(stripe_subscription_id, ''), backup_purge_after FROM lunas WHERE id = ?`, entry.ID).Scan(&last, &status, &sub, &currentDeadline)
	if last.Valid && int(last.Int64) >= day {
		return
	}
	// The countdown this warning belongs to must still be the running one: a
	// payment that landed meanwhile clears the deadline, and warning anyway
	// would tell a paid-up Luna its backups are about to go.
	if deadline > 0 && (!currentDeadline.Valid || currentDeadline.Int64 != deadline) {
		return
	}
	paymentFailed := sub != "" && paymentFailedStatus(status)
	payURL := ""
	if paymentFailed {
		var err error
		if payURL, err = billing.OpenInvoiceURL(sub); err != nil {
			slog.Warn("could not look up the unpaid bill's page for the warning mail", "entry", entry.ID, "error", err)
		}
	}
	sendPurgeWarning(deps.Mail, email, day, deadline, paymentFailed, payURL, entryMailLabel(entry))
	_, _ = deps.DB.Exec(`UPDATE lunas SET purge_mail_day = ? WHERE id = ?`, day, entry.ID)
}

func beginBackupPurgeForEntry(deps Deps, entry lunaEntry, email string) int64 {
	deadline := scheduleBackupPurgeForEntry(deps.DB, entry.ID)
	markAndSendPurgeWarning(deps, entry, email, 0, deadline)
	return deadline
}

func beginBackupPurgeForSubscription(deps Deps, subID string) {
	if subID == "" || deps.DB == nil {
		return
	}
	entry, found, err := entryForSubscription(deps.DB, subID)
	if err != nil || !found {
		return
	}
	var email string
	_ = deps.DB.QueryRow(`SELECT email FROM accounts WHERE id = ?`, entry.AccountID).Scan(&email)
	beginBackupPurgeForEntry(deps, entry, email)
}

// entryForSubscription resolves the entry owning a Stripe subscription.
func entryForSubscription(db *database.DB, subID string) (lunaEntry, bool, error) {
	e, err := scanLunaEntry(db.QueryRow(`SELECT `+lunaEntryColumns+` FROM lunas WHERE stripe_subscription_id = ?`, subID))
	if errors.Is(err, sql.ErrNoRows) {
		return lunaEntry{}, false, nil
	}
	return e, err == nil, err
}

func daysSincePurgeStart(purgeAfter, now int64) int {
	start := purgeAfter - int64(backupRetentionDays)*86400
	if now < start {
		return 0
	}
	return int((now - start) / 86400)
}

func shouldSendWarning(day, lastSent int) bool {
	if day < 0 || lastSent >= day {
		return false
	}
	for _, d := range purgeWarningDays {
		if d == day {
			return true
		}
	}
	return false
}

// ProcessRetention sends backup-delete warnings and deletes copies after 30 days,
// one Luna entry at a time.
func ProcessRetention(deps Deps, now int64) {
	if deps.DB == nil {
		return
	}
	if now <= 0 {
		now = time.Now().Unix()
	}
	rows, err := deps.DB.Query(`
		SELECT ` + lunaEntryColumns + `, COALESCE((SELECT email FROM accounts WHERE accounts.id = lunas.account_id), '')
		FROM lunas
		WHERE backup_purge_after IS NOT NULL AND backup_purge_after > 0
	`)
	if err != nil {
		slog.Error("retention query", "err", err)
		return
	}
	type row struct {
		entry lunaEntry
		email string
		last  int64
	}
	var list []row
	for rows.Next() {
		var r row
		var purgeMailDay sql.NullInt64
		var quota sql.NullInt64
		var has int
		// Scan through scanLunaEntry shape plus email. Columns are the
		// lunaEntryColumns list followed by the account email.
		if err := rows.Scan(&r.entry.ID, &r.entry.AccountID, &r.entry.DeviceID, &r.entry.Name, &r.entry.Subdomain,
			&has, &r.entry.BillingStatus, &r.entry.StripeCustomer, &r.entry.StripeSub, &quota,
			&r.entry.BackupPurgeAfter, &purgeMailDay, &r.email); err != nil {
			continue
		}
		r.entry.HasCard = has == 1
		r.entry.BackupQuotaBytes = quota
		r.entry.PurgeMailDay = purgeMailDay
		if purgeMailDay.Valid {
			r.last = purgeMailDay.Int64
		} else {
			r.last = -1
		}
		list = append(list, r)
	}
	rows.Close()
	for _, r := range list {
		if now >= r.entry.BackupPurgeAfter {
			purgeEntryBackups(deps, r.entry, r.email)
			continue
		}
		day := daysSincePurgeStart(r.entry.BackupPurgeAfter, now)
		if shouldSendWarning(day, int(r.last)) {
			markAndSendPurgeWarning(deps, r.entry, r.email, day, r.entry.BackupPurgeAfter)
		}
	}
	// Unlinking does not end paid storage. Clear former unlink deadlines.
	_, _ = deps.DB.Exec(`UPDATE luna_ids SET purge_after = 0 WHERE purge_after != 0`)
}

func purgeEntryBackups(deps Deps, entry lunaEntry, email string) {
	// Re-read the deadline: the entry list is a snapshot, and a payment that
	// landed while earlier entries purged clears the deadline. Purging from
	// the snapshot anyway would delete a paid Luna's backups.
	var currentDeadline sql.NullInt64
	_ = deps.DB.QueryRow(`SELECT backup_purge_after FROM lunas WHERE id = ?`, entry.ID).Scan(&currentDeadline)
	if !currentDeadline.Valid || currentDeadline.Int64 != entry.BackupPurgeAfter {
		return
	}
	if err := accounts.PurgeEntryStorage(context.Background(), deps.DB, deps.Store, entry.AccountID, entry.ID); err != nil {
		slog.Error("purge entry storage", "entry", entry.ID, "err", err)
		return
	}
	markAndSendPurgeWarning(deps, entry, email, backupRetentionDays, 0)
	_, _ = deps.DB.Exec(`UPDATE lunas SET backup_purge_after = NULL, purge_mail_day = ? WHERE id = ?`, backupRetentionDays, entry.ID)
}

// runInBackground starts slow work a request should not wait for. Tests swap it
// for a direct call so they can check the result.
var runInBackground = func(f func()) { go f() }

// deleteOffsiteCopiesNowEntry deletes one entry's offsite copies right after it
// turned off payment. The purge is recorded as due now (with the 30-day mails
// marked sent), so ProcessRetention finishes it if this process stops
// partway; only the "deleted" mail below goes out.
func deleteOffsiteCopiesNowEntry(deps Deps, entry lunaEntry, email string) {
	dueAt := time.Now().Unix()
	if _, err := deps.DB.Exec(`UPDATE lunas SET backup_purge_after = ?, purge_mail_day = ? WHERE id = ?`,
		dueAt, backupRetentionDays, entry.ID); err != nil {
		slog.Error("schedule immediate backup purge", "entry", entry.ID, "err", err)
	}
	runInBackground(func() {
		// A resubscription that landed before this purge runs wins: its
		// backups must not be deleted by the old turn-off.
		if current, found, loadErr := loadEntryBilling(deps.DB, entry.ID); loadErr == nil && found && current.StripeSub != "" {
			_, _ = deps.DB.Exec(`UPDATE lunas SET backup_purge_after = NULL WHERE id = ? AND backup_purge_after = ?`, entry.ID, dueAt)
			return
		}
		if err := accounts.PurgeEntryStorage(context.Background(), deps.DB, deps.Store, entry.AccountID, entry.ID); err != nil {
			slog.Error("purge entry storage after payment off; retention retries it", "entry", entry.ID, "err", err)
			return
		}
		_, _ = deps.DB.Exec(`UPDATE lunas SET backup_purge_after = NULL WHERE id = ? AND backup_purge_after = ?`, entry.ID, dueAt)
		email = strings.TrimSpace(email)
		if deps.Mail == nil || email == "" {
			return
		}
		if err := deps.Mail.Send(email, "Your offsite backups were deleted",
			"You turned off payment for offsite backup, so we deleted offsite backups for "+entryMailLabel(entry)+". Your files on Luna are not affected."); err != nil {
			slog.Warn("payment-off deletion mail failed", "err", err)
		}
	})
}

// deleteOffsiteCopiesNow deletes a whole account's offsite copies right after it
// turned off payment everywhere. Entry-scoped cancels use
// deleteOffsiteCopiesNowEntry; this account variant remains for account-wide
// paths.
func deleteOffsiteCopiesNow(deps Deps, accountID, email string) {
	entries, err := entryIDsForAccount(deps.DB, accountID)
	if err != nil {
		slog.Error("schedule immediate backup purge", "account", accountID, "err", err)
	}
	for _, entry := range entries {
		deleteOffsiteCopiesNowEntry(deps, entry, email)
	}
	if len(entries) == 0 {
		runInBackground(func() {
			if err := accounts.PurgeStorage(context.Background(), deps.DB, deps.Store, accountID); err != nil {
				slog.Error("purge storage after payment off; retention retries it", "account", accountID, "err", err)
			}
		})
	}
}

func entryIDsForAccount(db *database.DB, accountID string) ([]lunaEntry, error) {
	rows, err := db.Query(`SELECT `+lunaEntryColumns+` FROM lunas WHERE account_id = ?`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []lunaEntry
	for rows.Next() {
		e, err := scanLunaEntry(rows)
		if err != nil {
			continue
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// paymentFailedStatus: the subscription exists but its last bill is unpaid
// (declined, or waiting for the bank's confirmation).
func paymentFailedStatus(status string) bool {
	return status == "past_due" || status == "unpaid" || status == "incomplete"
}
