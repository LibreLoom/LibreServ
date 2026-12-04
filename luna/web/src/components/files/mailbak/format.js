// Small formatters for the email backup views. Sizes are in binary units
// (1 KB = 1024 B) the way mail apps show attachment sizes; dates are short
// because they sit beside names in dense lists.
const UNITS = ["B", "KB", "MB", "GB", "TB"];

/**
 * A short file or attachment size: `212 KB`, `1.2 MB`, `12.4 GB`.
 * Binary units (1 KB = 1024 B), one decimal from a megabyte up.
 * @param {number | null | undefined} bytes
 * @returns {string} "" when the size is unknown
 */
export function formatBytes(bytes) {
  if (bytes == null) return "";
  const n = Number(bytes);
  if (!Number.isFinite(n)) return "";
  if (n <= 0) return "0 B";
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // Kilobytes read better whole; from a megabyte up one decimal keeps `1.2 MB`
  // and `12.4 GB` readable, and a whole number drops the `.0`.
  const shown =
    unit >= 2 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
  return `${shown} ${UNITS[unit]}`;
}

const MONTH_DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const MONTH_DAY_YEAR = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});

/** Midnight where the reader is, so a date compares by calendar day, not by hours. */
function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * The day something happened: `Today`, `Yesterday`, `Nov 27`, or
 * `Nov 27, 2025` once it is from another year.
 * @param {number} unix seconds
 * @param {number} [now] milliseconds, as Date.now() gives
 * @returns {string} "" when the time is unknown
 */
export function formatWhen(unix, now = Date.now()) {
  const seconds = Number(unix) || 0;
  if (seconds <= 0) return "";
  const at = new Date(seconds * 1000);
  if (Number.isNaN(at.getTime())) return "";
  const today = new Date(now);
  const days = Math.round((startOfDay(today) - startOfDay(at)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return (at.getFullYear() === today.getFullYear() ? MONTH_DAY : MONTH_DAY_YEAR).format(at);
}

/**
 * How long ago something happened: `4 min ago`, `2 hours ago`, `Yesterday`.
 * @param {number} unix seconds
 * @param {number} [now] milliseconds, as Date.now() gives
 * @returns {string} "" when the time is unknown
 */
export function formatAgo(unix, now = Date.now()) {
  const seconds = Number(unix) || 0;
  if (seconds <= 0) return "";
  const diff = Math.max(0, now - seconds * 1000);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return formatWhen(seconds, now);
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The first letter or digit of a word, or "" when it has none. */
function firstMark(word) {
  for (const char of word) {
    if (LETTER_OR_DIGIT.test(char)) return char;
  }
  return "";
}

/**
 * Two letters for an avatar: `MC` for Maria Chen, `LA` for Landlord.
 * @param {string | null | undefined} name
 * @returns {string}
 */
export function initials(name) {
  const words = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) {
    return Array.from(words[0])
      .filter((char) => LETTER_OR_DIGIT.test(char))
      .slice(0, 2)
      .join("")
      .toUpperCase();
  }
  return `${firstMark(words[0])}${firstMark(words[words.length - 1])}`.toUpperCase();
}
