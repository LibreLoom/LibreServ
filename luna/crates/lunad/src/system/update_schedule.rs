//! Automatic update scheduling and the quiet-hours pattern it follows.
//!
//! The learner keeps only hourly counts of minutes in which somebody was
//! using Luna. A quiet window is the three consecutive quietest hours for a
//! weekday or weekend day, in Luna's own time zone. Until there is enough
//! history, the window is 02:00-05:00.
//!
//! The plan is one persisted value. The dashboard and Settings both read it,
//! and delaying it moves the same plan to the next quiet window.

use std::collections::BTreeMap;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::system::updates::{UpdateInfo, UpdateService};

const AUTO_KEY: &str = "updates.automatic";
const ACTIVITY_KEY: &str = "updates.activity";
const PLAN_KEY: &str = "updates.plan";
const SKIPPED_KEY: &str = "updates.skipped_version";
const HISTORY_DAYS: i64 = 28;
const QUIET_HOURS: u32 = 3;
const MIN_DAYS: usize = 7;
const FALLBACK_START: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DayActivity {
    weekday: u8,
    minutes: [u8; 24],
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ActivityHistory {
    days: BTreeMap<String, DayActivity>,
}

/// The quiet hours used for one kind of day.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QuietWindow {
    pub start_hour: u32,
    pub end_hour: u32,
    pub learned: bool,
}

/// The persisted automatic-install plan for the offered version.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdatePlan {
    pub version: String,
    pub scheduled_for: i64,
    pub window_start: i64,
    pub window_end: i64,
    /// scheduled, waiting, installing or failed.
    pub status: String,
    #[serde(default)]
    pub missed_windows: u32,
    #[serde(default)]
    pub attempted_version: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// What the web UI shows about the schedule.
#[derive(Debug, Clone, Serialize)]
pub struct ScheduleView {
    pub status: String,
    pub scheduled_for: i64,
    pub window_start: i64,
    pub window_end: i64,
    pub scheduled_label: String,
    pub short_label: String,
    pub window_label: String,
    pub window_end_label: String,
    pub missed_windows: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuietView {
    pub start_hour: u32,
    pub end_hour: u32,
    pub learned: bool,
    pub label: String,
    pub timezone: String,
}

/// The schedule fields added to the update response.
#[derive(Debug, Clone, Serialize)]
pub struct ScheduleState {
    pub automatic: bool,
    pub quiet_hours: QuietView,
    pub schedule: Option<ScheduleView>,
}

/// Automatic updates are on unless the Admin turned them off.
pub fn automatic_enabled(conn: &Connection) -> bool {
    crate::db::get_meta(conn, AUTO_KEY)
        .ok()
        .flatten()
        .map(|value| value != "false")
        .unwrap_or(true)
}

pub fn save_automatic(conn: &Connection, enabled: bool) -> anyhow::Result<()> {
    crate::db::set_meta(conn, AUTO_KEY, if enabled { "true" } else { "false" })
}

pub fn load_plan(conn: &Connection) -> Option<UpdatePlan> {
    let raw = crate::db::get_meta(conn, PLAN_KEY).ok().flatten()?;
    serde_json::from_str(&raw).ok()
}

fn save_plan(conn: &Connection, plan: &UpdatePlan) -> anyhow::Result<()> {
    let raw = serde_json::to_string(plan)?;
    crate::db::set_meta(conn, PLAN_KEY, &raw)
}

pub fn clear_plan(conn: &Connection) {
    let _ = conn.execute(
        "DELETE FROM meta WHERE key = ?1",
        rusqlite::params![PLAN_KEY],
    );
}

fn skipped_version(conn: &Connection) -> Option<String> {
    crate::db::get_meta(conn, SKIPPED_KEY)
        .ok()
        .flatten()
        .filter(|version| !version.is_empty())
}

fn load_history(conn: &Connection) -> ActivityHistory {
    crate::db::get_meta(conn, ACTIVITY_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_history(conn: &Connection, history: &ActivityHistory) -> anyhow::Result<()> {
    let raw = serde_json::to_string(history)?;
    crate::db::set_meta(conn, ACTIVITY_KEY, &raw)
}

fn date_key(tm: &libc::tm) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday
    )
}

fn local_tm(unix: i64) -> Option<libc::tm> {
    crate::time::local_tm(unix)
}

fn is_weekend(weekday: u8) -> bool {
    weekday == 0 || weekday == 6
}

/// Give every day in the retention range an entry, including days with no
/// activity at all, so quiet days count toward the seven-day minimum.
fn ensure_recent_days(history: &mut ActivityHistory, now: i64) {
    for offset in 0..=HISTORY_DAYS {
        if let Some(tm) = local_tm(now - offset * 86_400) {
            history
                .days
                .entry(date_key(&tm))
                .or_insert_with(|| DayActivity {
                    weekday: tm.tm_wday.clamp(0, 6) as u8,
                    minutes: [0; 24],
                });
        }
    }
    if let Some(cutoff) = local_tm(now - HISTORY_DAYS * 86_400) {
        let cutoff = date_key(&cutoff);
        history
            .days
            .retain(|day, _| day.as_str() >= cutoff.as_str());
    }
}

/// Keep the rolling calendar range current even on a day nobody used Luna.
pub fn ensure_history_days(conn: &Connection, now: i64) -> bool {
    let mut history = load_history(conn);
    let before = history.days.len();
    ensure_recent_days(&mut history, now);
    if history.days.len() == before {
        return true;
    }
    save_history(conn, &history).is_ok()
}

/// Record one active minute in the current local hour. Returns false when the
/// count could not be saved, so the caller will retry the same minute.
pub fn record_active_minute(conn: &Connection, now: i64) -> bool {
    let Some(tm) = local_tm(now) else {
        return false;
    };
    let hour = tm.tm_hour.clamp(0, 23) as usize;
    let mut history = load_history(conn);
    ensure_recent_days(&mut history, now);
    let key = date_key(&tm);
    let entry = history.days.entry(key).or_insert_with(|| DayActivity {
        weekday: tm.tm_wday.clamp(0, 6) as u8,
        minutes: [0; 24],
    });
    if entry.minutes[hour] < 60 {
        entry.minutes[hour] += 1;
    }
    save_history(conn, &history).is_ok()
}

/// The quietest three-hour block for a day, or the fallback without enough
/// history for that kind of day.
fn quiet_for_weekday(history: &ActivityHistory, weekday: u8) -> QuietWindow {
    let weekend = is_weekend(weekday);
    let days: Vec<&DayActivity> = history
        .days
        .values()
        .filter(|day| is_weekend(day.weekday) == weekend)
        .collect();
    if days.len() < MIN_DAYS {
        return QuietWindow {
            start_hour: FALLBACK_START,
            end_hour: (FALLBACK_START + QUIET_HOURS) % 24,
            learned: false,
        };
    }
    let mut totals = [0u32; 24];
    for day in days {
        for (hour, minutes) in day.minutes.iter().enumerate() {
            totals[hour] += u32::from(*minutes);
        }
    }
    let mut best_start = FALLBACK_START;
    let mut best_total = u32::MAX;
    let mut best_distance = u32::MAX;
    for start in 0..24u32 {
        let total = (0..QUIET_HOURS)
            .map(|offset| totals[((start + offset) % 24) as usize])
            .sum::<u32>();
        // On a tie, prefer the fallback's time of night, then the earlier block.
        let distance = (start + 24 - FALLBACK_START) % 24;
        let distance = distance.min(24 - distance);
        if total < best_total || (total == best_total && distance < best_distance) {
            best_start = start;
            best_total = total;
            best_distance = distance;
        }
    }
    QuietWindow {
        start_hour: best_start,
        end_hour: (best_start + QUIET_HOURS) % 24,
        learned: true,
    }
}

fn local_noon_plus(now: i64, days: i32) -> Option<libc::tm> {
    let mut tm = local_tm(now)?;
    tm.tm_mday += days;
    tm.tm_hour = 12;
    tm.tm_min = 0;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    // SAFETY: mktime only reads and writes the provided tm.
    let at = unsafe { libc::mktime(&mut tm) };
    if at == -1 { None } else { Some(tm) }
}

fn local_hour_on(day: &libc::tm, hour: u32, add_day: bool) -> Option<i64> {
    let mut tm = *day;
    tm.tm_hour = hour as i32;
    tm.tm_min = 0;
    tm.tm_sec = 0;
    if add_day {
        tm.tm_mday += 1;
    }
    tm.tm_isdst = -1;
    // SAFETY: mktime only reads and writes the provided tm.
    let at = unsafe { libc::mktime(&mut tm) };
    if at == -1 { None } else { Some(at as i64) }
}

/// The first quiet window whose start is after both `after` and `min_start`.
fn next_window(
    history: &ActivityHistory,
    now: i64,
    after: i64,
    min_start: i64,
) -> Option<(i64, i64, QuietWindow)> {
    for offset in 0..=8 {
        let day = local_noon_plus(now, offset)?;
        let quiet = quiet_for_weekday(history, day.tm_wday.clamp(0, 6) as u8);
        let start = local_hour_on(&day, quiet.start_hour, false)?;
        let end = local_hour_on(&day, quiet.end_hour, quiet.end_hour <= quiet.start_hour)?;
        if end <= start {
            continue;
        }
        if start > after && start > min_start {
            return Some((start, end, quiet));
        }
    }
    None
}

fn new_plan(
    history: &ActivityHistory,
    version: &str,
    now: i64,
    after: i64,
    min_start: i64,
    missed_windows: u32,
) -> Option<UpdatePlan> {
    let (start, end, _) = next_window(history, now, after, min_start)?;
    Some(UpdatePlan {
        version: version.to_string(),
        scheduled_for: start,
        window_start: start,
        window_end: end,
        status: "scheduled".to_string(),
        missed_windows,
        attempted_version: None,
        error: None,
    })
}

/// Read, repair and return the plan for this offer. `None` means automatic
/// installation is off or there is nothing installable.
pub fn ensure_plan(conn: &Connection, info: &UpdateInfo, now: i64) -> Option<UpdatePlan> {
    let automatic = automatic_enabled(conn);
    // `update_available` can stay true for a newer feed while no installable
    // OS part remains (already pending or rolled back). Only an OS part is an
    // installable offer here.
    if !automatic || !info.update_available || !info.reboot_required {
        clear_plan(conn);
        return None;
    }
    let history = load_history(conn);
    let skipped = skipped_version(conn);
    if skipped.as_deref() == Some(info.latest_version.as_str()) {
        // This exact version was skipped and has not changed. Keep the skip
        // even if the plan was cleared by turning automatic updates off.
        if let Some(mut plan) = load_plan(conn).filter(|p| p.version == info.latest_version) {
            if plan.status != "skipped" {
                plan.status = "skipped".to_string();
                plan.attempted_version = Some(plan.version.clone());
                let _ = save_plan(conn, &plan);
            }
            return Some(plan);
        }
        let mut plan = new_plan(&history, &info.latest_version, now, now, now, 0)?;
        plan.status = "skipped".to_string();
        plan.attempted_version = Some(plan.version.clone());
        let _ = save_plan(conn, &plan);
        return Some(plan);
    }
    if let Some(mut plan) = load_plan(conn) {
        if plan.version != info.latest_version {
            // A different release is a new decision, not a carry-over delay.
        } else if plan.status == "failed" || plan.status == "skipped" {
            return Some(plan);
        } else if plan.status == "installing"
            || plan.attempted_version.as_deref() == Some(info.latest_version.as_str())
        {
            // Reaching here means this process is not applying it: the attempt
            // marker is left from a crash, power cut or a failed write-out.
            plan.status = "failed".to_string();
            plan.error = Some("Luna restarted before the update finished.".to_string());
            let _ = save_plan(conn, &plan);
            return Some(plan);
        } else if now >= plan.window_end {
            if let Some(next) = new_plan(
                &history,
                &info.latest_version,
                now,
                now,
                plan.window_start,
                plan.missed_windows.saturating_add(1),
            ) {
                let _ = save_plan(conn, &next);
                return Some(next);
            }
        } else {
            let status = if now >= plan.window_start {
                "waiting"
            } else {
                "scheduled"
            };
            if plan.status != status {
                plan.status = status.to_string();
                let _ = save_plan(conn, &plan);
            }
            return Some(plan);
        }
    }
    let plan = new_plan(&history, &info.latest_version, now, now, now, 0)?;
    let _ = save_plan(conn, &plan);
    Some(plan)
}

/// Move the current plan to the next quiet window after its own window.
pub fn delay_plan(
    conn: &Connection,
    info: &UpdateInfo,
    now: i64,
) -> Result<Option<UpdatePlan>, &'static str> {
    let Some(plan) = ensure_plan(conn, info, now) else {
        return Ok(None);
    };
    delay_stored(conn, now, Some(plan))
}

/// Move an already stored plan without needing a fresh feed answer. This is
/// what the delay endpoint uses, so an Admin can still delay while offline.
pub fn delay_stored(
    conn: &Connection,
    now: i64,
    known: Option<UpdatePlan>,
) -> Result<Option<UpdatePlan>, &'static str> {
    let Some(plan) = known.or_else(|| load_plan(conn)) else {
        return Ok(None);
    };
    if plan.status == "failed" || plan.status == "skipped" {
        return Err(
            "This update won't install automatically. Install it now or wait for a newer version.",
        );
    }
    if plan.status == "installing" {
        return Err("Luna is installing this update now.");
    }
    let history = load_history(conn);
    let Some(mut next) = new_plan(&history, &plan.version, now, now, plan.window_start, 0) else {
        return Ok(Some(plan));
    };
    next.status = if now >= next.window_start {
        "waiting".to_string()
    } else {
        "scheduled".to_string()
    };
    save_plan(conn, &next).map_err(|_| "Luna couldn't save the new update time. Try again.")?;
    Ok(Some(next))
}

/// Remember that the automatic attempt for this exact plan is starting. This
/// is written before the install so a crash or power cut does not cause a
/// retry every night. False means the plan changed or could not be saved.
pub fn mark_attempt(conn: &Connection, version: &str, window_start: i64) -> bool {
    let Some(mut plan) = load_plan(conn) else {
        return false;
    };
    if plan.version != version
        || plan.window_start != window_start
        || !matches!(plan.status.as_str(), "scheduled" | "waiting")
        || plan.attempted_version.is_some()
    {
        return false;
    }
    plan.attempted_version = Some(version.to_string());
    plan.status = "installing".to_string();
    plan.error = None;
    save_plan(conn, &plan).is_ok()
}

pub fn mark_failed(conn: &Connection, version: &str, error: &str) {
    let Some(mut plan) = load_plan(conn) else {
        return;
    };
    if plan.version != version {
        return;
    }
    plan.attempted_version = Some(version.to_string());
    plan.status = "failed".to_string();
    plan.error = Some(error.to_string());
    let _ = save_plan(conn, &plan);
}

/// Stop automatic attempts for this version without turning automatic
/// updates off. A newer version starts with a fresh decision.
pub fn mark_skipped(conn: &Connection) -> bool {
    let Some(mut plan) = load_plan(conn) else {
        return false;
    };
    let version = plan.version.clone();
    let recorded = crate::db::set_meta(conn, SKIPPED_KEY, &version).is_ok();
    plan.attempted_version = Some(version);
    plan.status = "skipped".to_string();
    plan.error = None;
    recorded && save_plan(conn, &plan).is_ok()
}

/// Turn automatic installs on or off. Turning them off drops the plan;
/// turning them on plans the next window for the current offer.
pub fn set_automatic(
    conn: &Connection,
    enabled: bool,
    info: &UpdateInfo,
    now: i64,
) -> anyhow::Result<()> {
    save_automatic(conn, enabled)?;
    if enabled {
        ensure_plan(conn, info, now);
    } else {
        clear_plan(conn);
    }
    Ok(())
}

fn local_timezone_name() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim().trim_start_matches(':');
        if !tz.is_empty() {
            return tz.to_string();
        }
    }
    if let Ok(target) = std::fs::read_link("/etc/localtime") {
        let text = target.to_string_lossy();
        if let Some((_, zone)) = text.split_once("zoneinfo/") {
            return zone.to_string();
        }
    }
    std::fs::read_to_string("/etc/timezone")
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

fn scheduled_label(unix: i64) -> (String, String) {
    let Some(tm) = local_tm(unix) else {
        return (String::new(), String::new());
    };
    let day = WEEKDAYS[tm.tm_wday.clamp(0, 6) as usize];
    let month = MONTHS[tm.tm_mon.clamp(0, 11) as usize];
    (
        format!(
            "{day} {} {month} at {:02}:{:02}",
            tm.tm_mday, tm.tm_hour, tm.tm_min
        ),
        format!("{day} {:02}:{:02}", tm.tm_hour, tm.tm_min),
    )
}

fn quiet_view_for(history: &ActivityHistory, weekday: u8) -> QuietView {
    let quiet = quiet_for_weekday(history, weekday);
    QuietView {
        start_hour: quiet.start_hour,
        end_hour: quiet.end_hour,
        learned: quiet.learned,
        label: format!("{:02}:00 to {:02}:00", quiet.start_hour, quiet.end_hour),
        timezone: local_timezone_name(),
    }
}

fn clock_label(unix: i64) -> String {
    local_tm(unix)
        .map(|tm| format!("{:02}:{:02}", tm.tm_hour, tm.tm_min))
        .unwrap_or_default()
}

fn schedule_view(plan: &UpdatePlan, _history: &ActivityHistory) -> ScheduleView {
    let (scheduled_label, short_label) = scheduled_label(plan.scheduled_for);
    let window_start_label = clock_label(plan.window_start);
    let window_end_label = clock_label(plan.window_end);
    ScheduleView {
        status: plan.status.clone(),
        scheduled_for: plan.scheduled_for,
        window_start: plan.window_start,
        window_end: plan.window_end,
        scheduled_label,
        short_label,
        // Render the hours the plan actually enforces, not today's newly
        // learned pattern, so the displayed window cannot drift from it.
        window_label: format!("{window_start_label} to {window_end_label}"),
        window_end_label,
        missed_windows: plan.missed_windows,
        error: plan.error.clone(),
    }
}

/// The schedule fields for the API response. Ensures a plan exists when one
/// should, so a page opened before the background loop never sees a gap.
pub fn state_for(conn: &Connection, info: &UpdateInfo, now: i64, applying: bool) -> ScheduleState {
    let automatic = automatic_enabled(conn);
    // While an install is running, show its plan as-is. Checking it here would
    // mistake the attempt marker for a crashed attempt.
    let plan = if applying {
        load_plan(conn)
    } else {
        ensure_plan(conn, info, now)
    };
    let history = load_history(conn);
    let weekday = plan
        .as_ref()
        .and_then(|p| local_tm(p.window_start))
        .map(|tm| tm.tm_wday.clamp(0, 6) as u8)
        .or_else(|| local_noon_plus(now, 0).map(|tm| tm.tm_wday.clamp(0, 6) as u8))
        .unwrap_or(0);
    ScheduleState {
        automatic,
        quiet_hours: quiet_view_for(&history, weekday),
        schedule: plan.as_ref().map(|p| schedule_view(p, &history)),
    }
}

/// The schedule fields when no feed answer is available (offline toggle or
/// delay). Keeps the stored plan and learned hours; never creates a plan.
pub fn state_without_offer(conn: &Connection, now: i64) -> ScheduleState {
    let automatic = automatic_enabled(conn);
    let plan = load_plan(conn);
    let history = load_history(conn);
    let weekday = plan
        .as_ref()
        .and_then(|p| local_tm(p.window_start))
        .map(|tm| tm.tm_wday.clamp(0, 6) as u8)
        .or_else(|| local_noon_plus(now, 0).map(|tm| tm.tm_wday.clamp(0, 6) as u8))
        .unwrap_or(0);
    ScheduleState {
        automatic,
        quiet_hours: quiet_view_for(&history, weekday),
        schedule: plan.as_ref().map(|p| schedule_view(p, &history)),
    }
}

/// One scheduler pass. Called every half minute by lunad; most passes only
/// update the stored state or decide that Luna is still in use.
pub fn run_automatic(state: &crate::AppState) {
    let now = crate::db::now_unix();
    let version = crate::version().to_string();
    let Ok(info) = state.updates.check(&version, false) else {
        return;
    };
    if state.updates.is_applying() {
        return;
    }
    // The plan check, the activity check, claiming the install slot and the
    // attempt marker all happen under the DB lock. A delay or source change
    // therefore either lands before this claim (and fails the window match)
    // or sees the install already applying and refuses to change it.
    let plan = {
        let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
        if !automatic_enabled(&conn) || !info.update_available || !info.reboot_required {
            clear_plan(&conn);
            return;
        }
        let Some(plan) = ensure_plan(&conn, &info, now) else {
            return;
        };
        if !matches!(plan.status.as_str(), "scheduled" | "waiting")
            || plan.attempted_version.is_some()
            || now < plan.window_start
            || now >= plan.window_end
        {
            return;
        }
        // Somebody used Luna in the last ten minutes, file traffic happened in
        // the last five, or a request or background job is still running: try
        // again on the next pass while the window is open.
        let last_human = state
            .last_human_activity
            .load(std::sync::atomic::Ordering::Relaxed);
        let last_io = state
            .last_io_activity
            .load(std::sync::atomic::Ordering::Relaxed);
        let active = state.active_work.load(std::sync::atomic::Ordering::SeqCst);
        if active > 0
            || (last_human > 0 && now - last_human < 600)
            || (last_io > 0 && now - last_io < 300)
        {
            return;
        }
        if !state.updates.claim_apply() {
            return;
        }
        // Mark the attempt before installing: a power cut or crash mid-install
        // must not cause another automatic attempt at the same version. If the
        // marker cannot be saved, do not install.
        if !mark_attempt(&conn, &plan.version, plan.window_start) {
            state.updates.release_apply_claim();
            return;
        }
        plan
    };
    match state.updates.apply_claimed(&version) {
        Ok(done) => UpdateService::finish_install(done.reboot_required),
        Err(err) => {
            let text = err.to_string();
            let conn = state.db.lock().unwrap_or_else(|p| p.into_inner());
            mark_failed(&conn, &plan.version, &text);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        conn
    }

    fn offer(version: &str) -> UpdateInfo {
        UpdateInfo {
            current_version: "0.1.0".into(),
            latest_version: version.into(),
            update_available: true,
            release_notes: String::new(),
            checksum: String::new(),
            binary_name: String::new(),
            reboot_required: true,
            feed_is_newer: true,
            from_new_source: false,
        }
    }

    #[test]
    fn automatic_is_on_by_default_and_off_sticks() {
        let conn = conn();
        assert!(automatic_enabled(&conn));
        set_automatic(&conn, false, &offer("0.2.0"), 1_800_000_000).unwrap();
        assert!(!automatic_enabled(&conn));
        assert!(load_plan(&conn).is_none());
    }

    #[test]
    fn the_fallback_quiet_hours_are_two_to_five() {
        let window = quiet_for_weekday(&ActivityHistory::default(), 3);
        assert_eq!(window.start_hour, 2);
        assert_eq!(window.end_hour, 5);
        assert!(!window.learned);
    }

    #[test]
    fn a_plan_is_stable_and_delay_moves_it_one_window() {
        let conn = conn();
        let now = 1_800_000_000;
        let first = ensure_plan(&conn, &offer("0.2.0"), now).unwrap();
        let same = ensure_plan(&conn, &offer("0.2.0"), now + 60).unwrap();
        assert_eq!(first.window_start, same.window_start);
        let delayed = delay_plan(&conn, &offer("0.2.0"), now + 60)
            .unwrap()
            .unwrap();
        assert!(delayed.window_start > first.window_start);
        assert_eq!(delayed.missed_windows, 0);
    }

    #[test]
    fn an_attempt_is_not_repeated_after_a_restart() {
        let conn = conn();
        let now = 1_800_000_000;
        let first = ensure_plan(&conn, &offer("0.2.0"), now).unwrap();
        mark_attempt(&conn, "0.2.0", first.window_start);
        let after = ensure_plan(&conn, &offer("0.2.0"), first.window_start + 60).unwrap();
        assert_eq!(after.status, "failed");
        assert!(after.error.is_some());
    }

    #[test]
    fn a_stale_window_cannot_be_claimed_after_delay() {
        let conn = conn();
        let now = 1_800_000_000;
        let first = ensure_plan(&conn, &offer("0.2.0"), now).unwrap();
        let delayed = delay_stored(&conn, now, None).unwrap().unwrap();
        assert!(delayed.window_start > first.window_start);
        assert!(!mark_attempt(&conn, "0.2.0", first.window_start));
        assert_eq!(load_plan(&conn).unwrap().status, "scheduled");
    }

    #[test]
    fn delay_works_without_a_feed_answer() {
        let conn = conn();
        let now = 1_800_000_000;
        let first = ensure_plan(&conn, &offer("0.2.0"), now).unwrap();
        let delayed = delay_stored(&conn, now, None).unwrap().unwrap();
        assert_eq!(delayed.version, "0.2.0");
        assert!(delayed.window_start > first.window_start);
    }

    #[test]
    fn skipping_survives_toggling_automatic_updates() {
        let conn = conn();
        let now = 1_800_000_000;
        ensure_plan(&conn, &offer("0.2.0"), now).unwrap();
        assert!(mark_skipped(&conn));
        assert_eq!(
            ensure_plan(&conn, &offer("0.2.0"), now + 60)
                .unwrap()
                .status,
            "skipped"
        );
        set_automatic(&conn, false, &offer("0.2.0"), now + 60).unwrap();
        assert!(load_plan(&conn).is_none());
        set_automatic(&conn, true, &offer("0.2.0"), now + 60).unwrap();
        assert_eq!(
            ensure_plan(&conn, &offer("0.2.0"), now + 60)
                .unwrap()
                .status,
            "skipped"
        );
        // A newer version starts with a fresh automatic decision.
        assert_eq!(
            ensure_plan(&conn, &offer("0.3.0"), now + 60)
                .unwrap()
                .status,
            "scheduled"
        );
    }

    #[test]
    fn a_non_installable_offer_is_not_planned() {
        let conn = conn();
        let mut info = offer("0.2.0");
        info.reboot_required = false;
        assert!(ensure_plan(&conn, &info, 1_800_000_000).is_none());
        assert!(load_plan(&conn).is_none());
    }
}
