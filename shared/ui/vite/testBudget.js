import os from "node:os";

// A release build sharing the machine can make a jsdom page several times
// slower. Budgets are chosen once when the test process starts, from the
// 1-minute load, so a run stays predictable, and they are capped: past this
// point something is wrong and a hung test should fail rather than wait.
const MAX_FACTOR = 2;

/** How far to stretch a budget for the machine's current load, in [1, 2]. */
export function loadFactor() {
  const load = os.loadavg()[0];
  const cpus = Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
  if (!Number.isFinite(load) || load <= 0) return 1;
  const factor = Math.round((load / cpus) * 10) / 10;
  return Math.min(MAX_FACTOR, Math.max(1, factor));
}

/**
 * `baseMs` stretched by the machine's load, logged when it actually grows so a
 * slow run explains itself instead of looking like a stall.
 */
export function testBudget(baseMs) {
  const factor = loadFactor();
  if (factor <= 1) return baseMs;
  const ms = Math.round(baseMs * factor);
  console.info(`[test budget] machine is loaded (${factor.toFixed(1)}x): ${baseMs}ms -> ${ms}ms`);
  return ms;
}
