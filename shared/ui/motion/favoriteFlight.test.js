import { describe, expect, it } from "vitest";
import {
  FAVORITE_JUMP_MS,
  FAVORITE_RETURN_MS,
  favoriteJumpFrames,
  favoritePose,
  favoriteReturnFrames,
  favoriteReturnProgress,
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

describe("favoriteJumpFrames", () => {
  it("samples a 650ms spring from rest to the hold at 120fps", () => {
    const frames = favoriteJumpFrames(18);
    expect(FAVORITE_JUMP_MS).toBe(650);
    expect(frames).toHaveLength(79);
    expect(frames[0].offset).toBe(0);
    expect(frames.at(-1).offset).toBe(1);
    expect(frames[0].transform).toBe("translate(0px, 0px) rotate(0deg) scale(1, 1)");
    expect(frames.at(-1).transform).toBe(
      "translate(-3.06px, -3.42px) rotate(13deg) scale(1.98, 1.98)",
    );
  });

  it("overshoots and settles back onto the hold, with velocity stretch on the way out", () => {
    const frames = favoriteJumpFrames(18).map((frame) => parseTransform(frame.transform));
    const maxScale = Math.max(...frames.map((frame) => frame.scaleY));
    const maxStretch = Math.max(
      ...frames.map((frame) => Math.abs(frame.scaleY - frame.scaleX)),
    );
    expect(maxScale).toBeGreaterThan(2.02);
    expect(maxScale).toBeLessThan(2.1);
    expect(maxStretch).toBeGreaterThan(0.05);
    // It settles back down from the overshoot onto the 1.98 hold.
    expect(frames.at(-1).scaleX).toBe(1.98);
    expect(frames.at(-1).scaleY).toBe(1.98);
  });

  it("can resume from a live progress instead of snapping to rest", () => {
    const frames = favoriteJumpFrames(18, 0.5);
    const first = parseTransform(frames[0].transform);
    const live = favoritePose(0.5, 18);
    expect(first.scaleX).toBeCloseTo(live.scale, 3);
    expect(first.scaleY).toBeCloseTo(live.scale, 3);
    expect(first.x).toBeCloseTo(live.x, 2);
    expect(first.rotate).toBeCloseTo(live.rotate, 2);
    expect(frames.at(-1).transform).toBe(
      "translate(-3.06px, -3.42px) rotate(13deg) scale(1.98, 1.98)",
    );
  });
});

describe("favoriteReturnFrames", () => {
  it("starts exactly where the jump holds and returns to rest", () => {
    const out = favoriteJumpFrames(18);
    const back = favoriteReturnFrames(18);
    expect(FAVORITE_RETURN_MS).toBe(650);
    expect(back[0].transform).toBe(out.at(-1).transform);
    expect(back.at(-1).transform).toBe("translate(0px, 0px) rotate(0deg) scale(1, 1)");
  });

  it("bounces through a landing squash before settling", () => {
    const frames = favoriteReturnFrames(18).map((frame) => parseTransform(frame.transform));
    const minScale = Math.min(...frames.map((frame) => frame.scaleY));
    expect(minScale).toBeLessThan(0.92);
    expect(minScale).toBeGreaterThan(0.86);
    const maxStretch = Math.max(
      ...frames.map((frame) => Math.abs(frame.scaleY - frame.scaleX)),
    );
    expect(maxStretch).toBeGreaterThan(0.05);
  });

  it("reports live return progress for interrupted jumps", () => {
    expect(favoriteReturnProgress(0)).toBeCloseTo(1, 5);
    expect(favoriteReturnProgress(100)).toBeLessThan(0.5);
    expect(favoriteReturnProgress(100)).toBeGreaterThan(0);
    // The spring overshoots past rest into the landing squash.
    expect(favoriteReturnProgress(200)).toBeLessThan(0);
    expect(favoriteReturnProgress(FAVORITE_RETURN_MS)).toBeCloseTo(0, 2);
  });
});
