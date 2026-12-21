import { describe, expect, it } from "vitest";
import {
  FAVORITE_JUMP_MS,
  FAVORITE_RETURN_MS,
  FAVORITE_SLOW_MS,
  favoriteHangOffset,
  favoritePendingTransform,
  favoritePose,
  favoriteReturnProgress,
  favoriteReturnStart,
  favoriteReturnTransform,
} from "./favoriteFlight.js";

function parseTransform(transform) {
  const match = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) rotate\((-?[\d.]+)deg\) scale\((-?[\d.]+), (-?[\d.]+)\)/.exec(
    transform,
  );
  if (!match) throw new Error(`unexpected transform: ${transform}`);
  const [x, y, rotate, scaleX, scaleY] = match.slice(1).map(Number);
  return { x, y, rotate, scaleX, scaleY };
}

describe("favoritePose", () => {
  it("starts at rest and lands on the expanded, tilted hold", () => {
    expect(favoritePose(0)).toEqual({ x: 0, y: 0, scale: 1, rotate: 0 });

    const peak = favoritePose(1, 18);
    expect(peak.x).toBeCloseTo(-3.06, 3);
    expect(peak.y).toBeCloseTo(-3.42, 3);
    expect(peak.scale).toBeCloseTo(1.98, 3);
    expect(peak.rotate).toBeCloseTo(13, 3);
  });

  it("extends smoothly past the hold and past rest for spring overshoot", () => {
    expect(favoritePose(1.07, 18).scale).toBeGreaterThan(2);
    expect(favoritePose(-0.1, 18).scale).toBeLessThan(0.92);
  });
});

describe("favoriteHangOffset", () => {
  it("is zero at launch and fades into a slow non-repeating hover", () => {
    expect(favoriteHangOffset(0)).toEqual({ x: 0, y: 0, rotate: 0, scale: 0 });

    const samples = [650, 750, 850, 950].map((ms) => favoriteHangOffset(ms));
    for (const sample of samples) {
      expect(Math.abs(sample.x) + Math.abs(sample.y)).toBeGreaterThan(0);
    }
    // Each moment sits somewhere different on the float/sway/tilt paths.
    expect(new Set(samples.map((sample) => sample.y.toFixed(4))).size).toBe(samples.length);
  });
});

describe("favoritePendingTransform", () => {
  it("starts at rest and springs out with overshoot and squash-and-stretch", () => {
    expect(favoritePendingTransform(0, 18)).toBe(
      "translate(0px, 0px) rotate(0deg) scale(1, 1)",
    );

    const frames = [];
    for (let ms = 10; ms <= FAVORITE_SLOW_MS; ms += 10) {
      frames.push(parseTransform(favoritePendingTransform(ms, 18)));
    }
    const maxScale = Math.max(...frames.map((frame) => frame.scaleY));
    const maxStretch = Math.max(
      ...frames.map((frame) => Math.abs(frame.scaleY - frame.scaleX)),
    );
    const highest = Math.min(...frames.map((frame) => frame.y));

    expect(FAVORITE_JUMP_MS).toBe(650);
    expect(FAVORITE_SLOW_MS).toBe(1000);
    expect(maxScale).toBeGreaterThan(2.02);
    expect(maxScale).toBeLessThan(2.1);
    expect(maxStretch).toBeGreaterThan(0.05);
    // Even the overshoot stays inside the action pill around an 18px heart.
    expect(highest).toBeGreaterThan(-4.5);
  });

  it("keeps moving while it hangs instead of parking at the hold", () => {
    const at = (ms) => favoritePendingTransform(ms, 18);
    expect(at(700)).not.toBe(at(800));
    expect(at(800)).not.toBe(at(900));
    expect(at(900)).not.toBe(at(1000));
    expect(at(900)).not.toBe(favoritePendingTransform(650, 18));
  });

  it("can resume outward from a live progress", () => {
    const first = parseTransform(favoritePendingTransform(0, 18, 0.5));
    const live = favoritePose(0.5, 18);
    expect(first.scaleY).toBeCloseTo(live.scale, 3);
    expect(first.x).toBeCloseTo(live.x, 2);
  });
});

describe("favoriteReturnStart and favoriteReturnTransform", () => {
  it("starts from the exact live pose and velocity without a seam", () => {
    const elapsed = 420;
    const pending = parseTransform(favoritePendingTransform(elapsed, 18));
    const ret = favoriteReturnStart(elapsed, 18);
    const start = parseTransform(favoriteReturnTransform(ret, 0, 18));

    expect(start.x).toBeCloseTo(pending.x, 2);
    expect(start.y).toBeCloseTo(pending.y, 2);
    expect(start.rotate).toBeCloseTo(pending.rotate, 2);
    expect(start.scaleX).toBeCloseTo(pending.scaleX, 2);
    expect(start.scaleY).toBeCloseTo(pending.scaleY, 2);
  });

  it("reverses a quick result mid-flight and lands in a squash", () => {
    const ret = favoriteReturnStart(100, 18);
    const frames = [];
    for (let ms = 0; ms <= ret.durationMs; ms += 5) {
      frames.push(parseTransform(favoriteReturnTransform(ret, ms, 18)));
    }
    const minScale = Math.min(...frames.map((frame) => frame.scaleY));
    const end = frames.at(-1);

    expect(ret.durationMs).toBeLessThanOrEqual(FAVORITE_RETURN_MS * 2);
    expect(minScale).toBeLessThan(0.95);
    expect(end.x).toBeCloseTo(0, 1);
    expect(end.y).toBeCloseTo(0, 1);
    expect(end.scaleX).toBeCloseTo(1, 2);
  });

  it("returns a timed-out hang home with a visible landing rebound", () => {
    const ret = favoriteReturnStart(FAVORITE_SLOW_MS, 18);
    expect(ret.durationMs).toBe(650);
    const frames = [];
    for (let ms = 0; ms <= ret.durationMs; ms += 5) {
      frames.push(parseTransform(favoriteReturnTransform(ret, ms, 18)));
    }
    const minScale = Math.min(...frames.map((frame) => frame.scaleY));
    expect(minScale).toBeLessThan(0.92);
    expect(minScale).toBeGreaterThan(0.86);
    expect(frames.at(-1).scaleY).toBeCloseTo(1, 1);
  });

  it("reports live return progress for interrupted returns", () => {
    const ret = favoriteReturnStart(FAVORITE_SLOW_MS, 18);
    expect(favoriteReturnProgress(ret, 0)).toBe(ret.progress);
    expect(favoriteReturnProgress(ret, 0)).toBeCloseTo(1, 4);
    expect(favoriteReturnProgress(ret, 100)).toBeLessThan(1);
    expect(favoriteReturnProgress(ret, 100)).toBeGreaterThan(-0.2);
    expect(favoriteReturnProgress(ret, ret.durationMs)).toBeCloseTo(0, 1);
  });
});
