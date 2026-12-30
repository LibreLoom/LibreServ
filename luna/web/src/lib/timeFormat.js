// Time-of-day formatting for Luna: 24-hour by default, with a setting for
// 12-hour time. Built from parts so a browser locale cannot flip the cycle or
// insert narrow spaces before AM/PM.
const formatters = new Map();
const dateFormatters = new Map();

function dateFormatter(dateOptions) {
  const key = JSON.stringify(dateOptions) || "{}";
  let formatter = dateFormatters.get(key);
  if (!formatter) {
    if (dateFormatters.size >= 50) dateFormatters.clear();
    formatter = new Intl.DateTimeFormat(undefined, dateOptions);
    dateFormatters.set(key, formatter);
  }
  return formatter;
}

function partsFormatter(timeZone) {
  const key = timeZone || "";
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone ? { timeZone } : {}),
    });
    formatters.set(key, formatter);
  }
  return formatter;
}

function hourMinute(date, timeZone) {
  let hour = 0;
  let minute = 0;
  for (const part of partsFormatter(timeZone).formatToParts(date)) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return { hour, minute };
}

/**
 * Format a clock time: `14:05` by default, or `2:05 PM` in 12-hour mode.
 * @param {Date | string | number | null | undefined} dateInput
 * @param {boolean} [use12Hour]
 * @param {{ timeZone?: string }} [options]
 * @returns {string} "" when the value is not a valid date
 */
export function formatTimeOfDay(dateInput, use12Hour = false, options = {}) {
  if (dateInput == null || dateInput === "") return "";
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return "";
  const { hour, minute } = hourMinute(date, options.timeZone);
  const mm = String(minute).padStart(2, "0");
  if (!use12Hour) return `${String(hour).padStart(2, "0")}:${mm}`;
  const hour12 = hour % 12 || 12;
  return `${hour12}:${mm} ${hour < 12 ? "AM" : "PM"}`;
}

/**
 * Format a local date and clock time, like `Nov 27, 2026, 14:05`, with the
 * date portion following the reader's locale and the given date options.
 * @param {Date | string | number | null | undefined} dateInput
 * @param {boolean} [use12Hour]
 * @param {Intl.DateTimeFormatOptions} [dateOptions]
 * @returns {string} "" when the value is not a valid date
 */
export function formatDateTime(dateInput, use12Hour = false, dateOptions = {}) {
  if (dateInput == null || dateInput === "") return "";
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) return "";
  const datePart = dateFormatter(dateOptions).format(date);
  const timePart = formatTimeOfDay(date, use12Hour, { timeZone: dateOptions.timeZone });
  return datePart ? `${datePart}, ${timePart}` : timePart;
}
