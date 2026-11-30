import { useEffect, useRef, useState } from "react";

/** Samples older than this are dropped, so a stalled count stops claiming a time. */
const WINDOW_MS = 30_000;
/** A rate needs at least this much history before it is worth showing. */
const MIN_SPAN_MS = 8_000;

/**
 * A remaining count at a moment.
 * @typedef {{ at: number, left: number }} IndexSample
 */

/**
 * Estimate how many seconds are left from samples of a remaining count.
 * Uses the first and last sample in the window, so one noisy poll does not
 * swing the answer. Returns null when there is not enough steady progress.
 *
 * @param {IndexSample[]} samples
 * @returns {number | null}
 */
export function etaSecondsFromSamples(samples) {
  if (samples.length < 2) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const spanMs = last.at - first.at;
  if (spanMs < MIN_SPAN_MS) return null;
  const left = last.left;
  const done = first.left - left;
  if (left <= 0 || done <= 0) return null;
  return (left * spanMs) / done / 1000;
}

/**
 * Long form for a tooltip: "About 2 minutes left".
 * @param {number | null} seconds
 * @returns {string | null}
 */
export function formatEta(seconds) {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return "Less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `About ${minutes} ${minutes === 1 ? "minute" : "minutes"} left`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `About ${hours} ${hours === 1 ? "hour" : "hours"} left`;
  return null;
}

/**
 * Short form for the chip itself: "~2 min".
 * @param {number | null} seconds
 * @returns {string | null}
 */
export function formatEtaShort(seconds) {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return "<1 min";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `~${hours} hr`;
  return null;
}

/**
 * Turn a polled remaining count into an estimated time left. It samples when
 * the count changes, keeps a short window, and starts over when new work
 * arrives or the task changes. ETA appears only after a steady drop.
 *
 * @param {number | null | undefined} left
 * @param {{ active?: boolean, id?: string }} [options]
 * @returns {{ etaSeconds: number | null, etaText: string | null, etaShort: string | null }}
 */
export function useIndexEta(left, { active = true, id = "" } = {}) {
  /** @type {import("react").MutableRefObject<IndexSample[]>} */
  const samples = useRef([]);
  const lastId = useRef(id);
  const lastLeft = useRef(/** @type {number | null} */ (null));
  const [etaSeconds, setEtaSeconds] = useState(/** @type {number | null} */ (null));

  useEffect(() => {
    const count = typeof left === "number" && Number.isFinite(left) ? left : null;
    if (!active || count === null || count <= 0) {
      samples.current = [];
      lastId.current = id;
      lastLeft.current = null;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- derived from the polled count, not render state
      setEtaSeconds(null);
      return;
    }
    if (lastId.current !== id) {
      samples.current = [];
      lastId.current = id;
      lastLeft.current = null;
    }
    const previous = lastLeft.current;
    // A count that goes up is new work, not a slower rate.
    if (previous !== null && count > previous) samples.current = [];
    if (previous === count) return;
    const now = Date.now();
    const list = samples.current;
    list.push({ at: now, left: count });
    lastLeft.current = count;
    // Keep the window recent, but always keep one sample before the edge so
    // the span still covers roughly WINDOW_MS.
    while (list.length > 2 && now - list[1].at > WINDOW_MS) list.shift();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the ETA follows the latest poll
    setEtaSeconds(etaSecondsFromSamples(list));
  }, [active, id, left]);

  return {
    etaSeconds,
    etaText: formatEta(etaSeconds),
    etaShort: formatEtaShort(etaSeconds),
  };
}
