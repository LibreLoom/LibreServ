package billing

import (
	"database/sql"
	"fmt"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/database"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/stripe/stripe-go/v87"
	"github.com/stripe/stripe-go/v87/billing/meterevent"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/config"
	"gt.plainskill.net/LibreLoom/LunaConnect/internal/providers"
)

// Billing model (Backblaze B2–style, LibreLoom retail rates):
//
//   Storage charge = average GB stored over the UTC calendar month × $0.008/GB.
//   We sample stored bytes hourly into billing_storage_samples, compute the
//   arithmetic mean ourselves, and report that average to Stripe with meter
//   aggregation "last" (gauge: "average GB so far this period"). Emptying for
//   one day before invoice does not zero the month — 27 TB × 29 days + 0 × 1
//   day ≈ 26.1 TB average.
//
//   Egress: downloads are free up to 3× average monthly storage (byte-for-byte).
//   Overage GB = floor(max(0, egress_bytes − 3×avg_storage_bytes) / 1e9),
//   billed at $0.01/GB via a second meter (also aggregation "last").
//
// Period key is UTC YYYY-MM (calendar month). Subscribe anchors each Stripe
// billing cycle to 00:00 UTC on the 1st, so a Stripe period and a usage month
// are the same span (a new customer's first period is the partial month).

const (
	EgressFreeMultiplier = 3
	DollarsPerEgressGB   = 0.01
)

// PeriodKeyUTC returns the UTC calendar-month key (YYYY-MM) for t.
func PeriodKeyUTC(t time.Time) string {
	return t.UTC().Format("2006-01")
}

// AverageStoredBytes is the arithmetic mean of samples (B2-style monthly average).
func AverageStoredBytes(sampleSum, sampleCount int64) int64 {
	if sampleCount <= 0 {
		return 0
	}
	return sampleSum / sampleCount
}

// EgressOverageGB is download GB billed after the free 3× average-storage allowance.
// free_bytes = 3 × avg_storage_bytes; overage_gb = floor(max(0, egress − free) / 1e9).
func EgressOverageGB(avgStorageBytes, egressBytes int64) int64 {
	if egressBytes <= 0 {
		return 0
	}
	free := EgressFreeMultiplier * avgStorageBytes
	if free < 0 {
		free = 0
	}
	over := egressBytes - free
	if over <= 0 {
		return 0
	}
	return over / BytesPerGB
}

// EstimateMonthUSD estimates the month's bill for UI (average so far): storage
// plus egress overage, with the monthly minimum applied. It is the same
// arithmetic the meters bill, so the number shown is the number charged.
func EstimateMonthUSD(avgStorageBytes, egressBytes int64) float64 {
	return float64(MonthMills(avgStorageBytes, egressBytes)) / float64(MillsPerDollar)
}

// MonthMills is a month's bill in thousandths of a cent: storage at the
// metered quantity, plus egress overage, floored at the monthly minimum once
// anything is stored. Egress alone never triggers the floor — an account with
// nothing stored is not billed.
func MonthMills(avgStorageBytes, egressBytes int64) int64 {
	if avgStorageBytes <= 0 {
		return 0
	}
	storageGB, overGB := MeteredQuantities(avgStorageBytes, egressBytes)
	return storageGB*MillsPerGBStorage + overGB*MillsPerGBEgress
}

// MeteredQuantities returns the two quantities reported to Stripe for a month,
// with the minimum applied across both meters.
//
// The minimum is on the month's whole bill: total = max($3, storage + egress).
// Stripe bills each meter on its own, so the top-up is carried on the storage
// meter — storage is raised until storage + egress reaches the minimum, and
// never lowered below what the account actually stores:
//
//	storageMills = max(realStorageMills, minimum − egressMills)
//
// Above the minimum this is just the real storage. Below it, the top-up makes
// up the difference. When egress overage alone already exceeds the minimum the
// top-up goes negative and storage bills at its real size — the account pays
// its actual egress plus its actual (small) storage, which is what "at least
// the minimum, otherwise what you used" means.
//
// This uses the raw GB count, not UsageQuantityGB: that function floors storage
// on its own, which would put egress on top of the minimum instead of counting
// toward it.
func MeteredQuantities(avgStorageBytes, egressBytes int64) (storageGB, overGB int64) {
	if avgStorageBytes <= 0 {
		return 0, 0
	}
	overGB = EgressOverageGB(avgStorageBytes, egressBytes)
	storageGB = avgStorageBytes / BytesPerGB

	// Round the top-up up so the total never lands below the minimum.
	if need := MinimumMonthlyMills - overGB*MillsPerGBEgress; need > 0 {
		if topUp := (need + MillsPerGBStorage - 1) / MillsPerGBStorage; storageGB < topUp {
			storageGB = topUp
		}
	}
	return storageGB, overGB
}

// SampleEntryStorage records the current stored size for every Luna entry
// that has ever stored data or has an active subscription. Call at least
// hourly. Stored bytes are the entry identities' packs, records and
// pending-delete bytes, including legacy identities with no entry id whose
// device now belongs to the entry.
func SampleEntryStorage(db *database.DB) {
	if db == nil {
		return
	}
	now := time.Now().UTC()
	period := PeriodKeyUTC(now)
	ts := now.Unix()
	hourBucket := ts - (ts % 3600)

	ids := "(SELECT luna_id FROM luna_ids li WHERE li.account_id = e.account_id AND " + entryIdentitiesMatch("li", "e") + ")"
	rows, err := db.Query(`
SELECT e.id, ` + entryStoredBytesSQL("e") + `
FROM lunas e
WHERE (e.stripe_subscription_id IS NOT NULL AND e.stripe_subscription_id != '')
   OR EXISTS (SELECT 1 FROM storage_packs sp WHERE sp.account_id = e.account_id AND sp.luna_id IN ` + ids + `)
   OR EXISTS (SELECT 1 FROM storage_records sr WHERE sr.account_id = e.account_id AND sr.luna_id IN ` + ids + `)`)
	if err != nil {
		slog.Warn("storage sample query failed", "error", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var entryID string
		var bytes int64
		if err := rows.Scan(&entryID, &bytes); err != nil {
			continue
		}
		_, err := db.Exec(`
INSERT INTO billing_storage_samples (entry_id, period_ym, sampled_at, stored_bytes)
VALUES (?, ?, ?, ?)
ON CONFLICT(entry_id, sampled_at) DO UPDATE SET stored_bytes = excluded.stored_bytes, period_ym = excluded.period_ym`,
			entryID, period, hourBucket, bytes)
		if err != nil {
			slog.Warn("storage sample insert failed", "entry", entryID, "error", err)
		}
		_, _ = db.Exec(`
INSERT INTO billing_period_egress (entry_id, period_ym, egress_bytes)
VALUES (?, ?, 0)
ON CONFLICT(entry_id, period_ym) DO NOTHING`, entryID, period)
	}
	cutoff := now.AddDate(0, -2, 0).Format("2006-01")
	_, _ = db.Exec(`DELETE FROM billing_storage_samples WHERE period_ym < ?`, cutoff)
	_, _ = db.Exec(`DELETE FROM billing_period_egress WHERE period_ym < ?`, cutoff)
}

// entryIdentitiesMatch is a SQL condition (with the given luna_ids alias li
// and lunas alias e) for an identity belonging to the entry: its entry_id
// matches, or it predates entry ids and its bound device is the entry's
// current device.
func entryIdentitiesMatch(li, e string) string {
	return "(" + li + ".entry_id = " + e + ".id OR ((" + li + ".entry_id IS NULL OR " + li + ".entry_id = '') AND " + e + ".device_id IS NOT NULL AND li.device_id = " + e + ".device_id))"
}

// entryStoredBytesSQL is the stored-bytes expression for a lunas row aliased
// e: its identities' packs, records and pending-delete bytes.
func entryStoredBytesSQL(e string) string {
	match := "(" + e + ".account_id = li.account_id AND " + entryIdentitiesMatch("li", e) + ")"
	ids := "(SELECT luna_id FROM luna_ids li WHERE " + match + ")"
	return "COALESCE((SELECT SUM(size) FROM storage_packs p WHERE p.account_id = " + e + ".account_id AND p.luna_id IN " + ids + "), 0)" +
		" + COALESCE((SELECT SUM(bytes) FROM storage_records r WHERE r.account_id = " + e + ".account_id AND r.luna_id IN " + ids + "), 0)" +
		" + COALESCE((SELECT SUM(size) FROM storage_pending_deletes q WHERE q.account_id = " + e + ".account_id AND q.luna_id IN " + ids + "), 0)"
}

// EntryStoredBytes returns one entry's current stored bytes (packs, records
// and pending-delete bytes of its identities), for callers outside this
// package that need the same figure the sampler uses.
func EntryStoredBytes(db *database.DB, entryID string) int64 {
	if db == nil || entryID == "" {
		return 0
	}
	var n int64
	_ = db.QueryRow(`SELECT `+entryStoredBytesSQL("e")+` FROM lunas e WHERE e.id = ?`, entryID).Scan(&n)
	return n
}

// RecordEgress adds successful download bytes to the entry's current UTC month.
func RecordEgress(db *database.DB, entryID string, bytes int64) {
	if db == nil || entryID == "" || bytes <= 0 {
		return
	}
	period := PeriodKeyUTC(time.Now())
	_, err := db.Exec(`
INSERT INTO billing_period_egress (entry_id, period_ym, egress_bytes)
VALUES (?, ?, ?)
ON CONFLICT(entry_id, period_ym) DO UPDATE SET egress_bytes = egress_bytes + excluded.egress_bytes`,
		entryID, period, bytes)
	if err != nil {
		slog.Warn("egress record failed", "entry", entryID, "error", err)
	}
}

// PeriodUsage holds average storage and egress for one Luna entry in a period.
type PeriodUsage struct {
	EntryID         string
	AccountID       string
	CustomerID      string
	AvgStorageBytes int64
	EgressBytes     int64
	SampleCount     int64
}

// LoadEntryPeriodUsage returns month-to-date average storage + egress for
// billed entries.
func LoadEntryPeriodUsage(db *database.DB, period string) ([]PeriodUsage, error) {
	return loadEntryPeriodUsage(db, period, "")
}

// loadEntryPeriodUsage is LoadEntryPeriodUsage for every billed entry, or,
// when entryID is set, for that one entry whatever its subscription state.
// The final charge needs the latter: "Turn off payment" detaches the
// subscription from the entry before it reports the month's last usage.
func loadEntryPeriodUsage(db *database.DB, period, entryID string) ([]PeriodUsage, error) {
	if db == nil {
		return nil, nil
	}
	if period == "" {
		period = PeriodKeyUTC(time.Now())
	}
	where := `e.stripe_customer_id IS NOT NULL AND e.stripe_customer_id != ''
  AND e.stripe_subscription_id IS NOT NULL AND e.stripe_subscription_id != ''
  AND e.has_card = 1`
	args := []any{period, period}
	if entryID != "" {
		where = `e.stripe_customer_id IS NOT NULL AND e.stripe_customer_id != '' AND e.id = ?`
		args = append(args, entryID)
	}
	rows, err := db.Query(`
SELECT e.id, e.account_id, e.stripe_customer_id,
       COALESCE(s.sample_sum, 0), COALESCE(s.sample_count, 0),
       COALESCE(e2.egress_bytes, 0),
       `+entryStoredBytesSQL("e")+`
FROM lunas e
LEFT JOIN (
  SELECT entry_id, SUM(stored_bytes) AS sample_sum, COUNT(*) AS sample_count
  FROM billing_storage_samples WHERE period_ym = ?
  GROUP BY entry_id
) s ON s.entry_id = e.id
LEFT JOIN billing_period_egress e2 ON e2.entry_id = e.id AND e2.period_ym = ?
WHERE `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PeriodUsage
	for rows.Next() {
		var u PeriodUsage
		var sum, count, currentBytes int64
		if err := rows.Scan(&u.EntryID, &u.AccountID, &u.CustomerID, &sum, &count, &u.EgressBytes, &currentBytes); err != nil {
			continue
		}
		u.SampleCount = count
		if count > 0 {
			u.AvgStorageBytes = AverageStoredBytes(sum, count)
		} else {
			u.AvgStorageBytes = currentBytes
		}
		out = append(out, u)
	}
	return out, nil
}

// EntryPeriodUsage returns average storage + egress for one Luna entry (UI).
func EntryPeriodUsage(db *database.DB, entryID string) (avgBytes, egressBytes int64) {
	if db == nil || entryID == "" {
		return 0, 0
	}
	period := PeriodKeyUTC(time.Now())
	var sum, count sql.NullInt64
	_ = db.QueryRow(`
SELECT SUM(stored_bytes), COUNT(*) FROM billing_storage_samples
WHERE entry_id = ? AND period_ym = ?`, entryID, period).Scan(&sum, &count)
	if count.Valid && count.Int64 > 0 && sum.Valid {
		avgBytes = AverageStoredBytes(sum.Int64, count.Int64)
	} else {
		avgBytes = EntryStoredBytes(db, entryID)
	}
	_ = db.QueryRow(`
SELECT COALESCE(egress_bytes,0) FROM billing_period_egress
WHERE entry_id = ? AND period_ym = ?`, entryID, period).Scan(&egressBytes)
	return avgBytes, egressBytes
}

// ReportUsage samples once (call it hourly), then reports period-average
// storage GB and egress overage GB to Stripe Billing Meters (aggregation must be Last on both).
func ReportUsage(db *database.DB) {
	if db == nil {
		return
	}
	// Sampling feeds the month average and must run even when Stripe is off.
	SampleEntryStorage(db)
	providers.RefreshStripe()
	st := config.Stripe()
	if !st.Ready() {
		return
	}
	storageMeter := strings.TrimSpace(st.MeterEventName)
	if storageMeter == "" {
		slog.Warn("stripe meter events skipped: meter_event_name not set")
		return
	}

	reportUsageFor(db, "", storageMeter)
}

// ReportEntryUsage sends one entry's month-so-far usage to Stripe right
// away and returns the quantities it sent (ok is false when nothing was sent).
// Stripe processes meter events with a delay of about a minute, so before a
// final invoice wait with WaitForReportedUsage: an invoice cut right away bills
// whatever Stripe had processed by then.
func ReportEntryUsage(db *database.DB, entryID string) (storageGB, overGB int64, ok bool) {
	if db == nil || entryID == "" {
		return 0, 0, false
	}
	providers.RefreshStripe()
	st := config.Stripe()
	if !st.Ready() {
		return 0, 0, false
	}
	storageMeter := strings.TrimSpace(st.MeterEventName)
	if storageMeter == "" {
		slog.Warn("stripe meter events skipped: meter_event_name not set")
		return 0, 0, false
	}
	sent := reportUsageFor(db, entryID, storageMeter)
	q, ok := sent[entryID]
	return q[0], q[1], ok
}

// reportUsageFor reports every billed entry, or only entryID when it is
// set, and returns the storage and egress quantities sent per entry.
func reportUsageFor(db *database.DB, entryID, storageMeter string) map[string][2]int64 {
	sent := map[string][2]int64{}
	period := PeriodKeyUTC(time.Now())
	usages, err := loadEntryPeriodUsage(db, period, entryID)
	if err != nil {
		slog.Warn("usage query failed", "error", err)
		return sent
	}
	st := config.Stripe()
	stripe.Key = st.SecretKey
	egressMeter := strings.TrimSpace(st.EgressMeterEventName)
	now := time.Now().Unix()
	for _, u := range usages {
		if entryID != "" && u.EntryID != entryID {
			continue
		}
		if !strings.HasPrefix(u.CustomerID, "cus_") {
			slog.Warn("skip meter event: not a stripe customer id")
			continue
		}
		// Egress is only billed when its meter is configured. When it is not,
		// overage is not charged and must not count toward the minimum either,
		// or the top-up would silently absorb a cost we never bill.
		billedEgress := u.EgressBytes
		if egressMeter == "" {
			billedEgress = 0
		}
		storageGB, overGB := MeteredQuantities(u.AvgStorageBytes, billedEgress)
		ident := fmt.Sprintf("%s-storage-%s-%d", u.CustomerID, period, now)
		_, err := meterevent.New(&stripe.BillingMeterEventParams{
			EventName:  stripe.String(storageMeter),
			Identifier: stripe.String(ident),
			Timestamp:  stripe.Int64(now),
			Payload: map[string]string{
				"stripe_customer_id": u.CustomerID,
				"value":              strconv.FormatInt(storageGB, 10),
			},
		})
		if err != nil {
			slog.Warn("stripe storage meter event failed", "customer", u.CustomerID, "error", err)
			continue
		}

		if egressMeter == "" {
			sent[u.EntryID] = [2]int64{storageGB, 0}
			continue
		}
		eident := fmt.Sprintf("%s-egress-%s-%d", u.CustomerID, period, now)
		_, err = meterevent.New(&stripe.BillingMeterEventParams{
			EventName:  stripe.String(egressMeter),
			Identifier: stripe.String(eident),
			Timestamp:  stripe.Int64(now),
			Payload: map[string]string{
				"stripe_customer_id": u.CustomerID,
				"value":              strconv.FormatInt(overGB, 10),
			},
		})
		if err != nil {
			slog.Warn("stripe egress meter event failed", "customer", u.CustomerID, "error", err)
			continue
		}
		sent[u.EntryID] = [2]int64{storageGB, overGB}
	}
	return sent
}
