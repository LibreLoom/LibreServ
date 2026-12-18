import { useContext, useCallback } from "react";
import { ThemeContext } from "@libreloom/ui/context/ThemeContext.jsx";
import { formatTimeOfDay, formatDateTime as formatDateTimeValue } from "../lib/timeFormat.js";

// Reads the shared 12-hour time setting. Missing context (isolated component
// tests) keeps the app default of 24-hour time.
export function useTimeFormat() {
  const context = useContext(ThemeContext);
  const use12Hour = Boolean(context?.use12HourTime);

  /** @param {Date | string | number | null | undefined} dateInput @param {{ timeZone?: string }} [options] */
  const formatTime = useCallback(
    (dateInput, options = {}) => formatTimeOfDay(dateInput, use12Hour, options),
    [use12Hour],
  );

  /** @param {Date | string | number | null | undefined} dateInput @param {Intl.DateTimeFormatOptions} [dateOptions] */
  const formatDateTime = useCallback(
    (dateInput, dateOptions = {}) => formatDateTimeValue(dateInput, use12Hour, dateOptions),
    [use12Hour],
  );

  return {
    use12HourTime: use12Hour,
    formatTime,
    formatDateTime,
  };
}
