import { describe, expect, it } from "vitest";
import { M3_SPRING, springDurationMs, springKeyframes, springSnapshot, springStateAt } from "./index.js";

describe("M3 Expressive springs", () => {
  it("keeps the spatial default spring overshooting slightly and the resize/collapse springs closed", () => {
    const spatial = { from: 0, to: 100, velocity: 0 };
    const maxSpatial = Math.max(
      ...Array.from({ length: 200 }, (_, index) =>
        springStateAt(M3_SPRING.spatialDefault, spatial, index * 0.005).value,
      ),
    );
    expect(maxSpatial).toBeGreaterThan(100);
    expect(maxSpatial).toBeLessThan(102);

    for (const closed of [M3_SPRING.resize, M3_SPRING.collapse]) {
      const max = Math.max(
        ...Array.from({ length: 200 }, (_, index) =>
          springStateAt(closed, spatial, index * 0.005).value,
        ),
      );
      expect(max).toBeLessThanOrEqual(100);
    }
  });

  it("starts at the given position and velocity and settles on the target", () => {
    for (const spring of [
      M3_SPRING.spatialDefault,
      M3_SPRING.resize,
      M3_SPRING.effectsFast,
    ]) {
      const track = { from: 20, to: 180, velocity: 300 };
      expect(springStateAt(spring, track, 0)).toEqual({ value: 20, velocity: 300 });
      const end = springStateAt(spring, track, 2);
      expect(end.value).toBeCloseTo(180, 3);
      expect(Math.abs(end.velocity)).toBeLessThan(1);
    }
  });

  it("uses the published settle time for rest-to-rest motion regardless of distance", () => {
    const geometry = M3_SPRING.resize;
    const small = springDurationMs(geometry, { width: { from: 60, to: 70, velocity: 0 } });
    const large = springDurationMs(geometry, { width: { from: 60, to: 1200, velocity: 0 } });
    expect(small).toBe(geometry.settleMs);
    expect(large).toBe(geometry.settleMs);
  });

  it("extends the window for an interrupted spring carrying velocity", () => {
    const spring = M3_SPRING.resize;
    const fromRest = springDurationMs(spring, {
      width: { from: 60, to: 200, velocity: 0 },
    });
    const withVelocity = springDurationMs(spring, {
      width: { from: 150, to: 60, velocity: -600 },
    });
    expect(fromRest).toBe(spring.settleMs);
    expect(withVelocity).toBeGreaterThan(fromRest);
  });

  it("samples keyframes with exact endpoints and matching offsets", () => {
    const spring = M3_SPRING.resize;
    const track = { from: 28, to: 63, velocity: 120 };
    const { frames, durationMs } = springKeyframes(spring, { width: track });
    expect(frames[0]).toEqual({ offset: 0, width: "28px" });
    expect(frames.at(-1)).toEqual({ offset: 1, width: "63px" });
    expect(frames.length).toBeGreaterThan(2);
    expect(durationMs).toBeGreaterThanOrEqual(spring.settleMs);
    for (let index = 1; index < frames.length; index += 1) {
      expect(frames[index].offset).toBeGreaterThan(frames[index - 1].offset);
    }
  });

  it("reflects a floor hit into a small spring rebound only when bounce is requested", () => {
    const { frames } = springKeyframes(
      M3_SPRING.spatialDefault,
      { height: { from: 100, to: 0, velocity: 0 } },
      { minValue: 0, bounce: 1 },
    );
    const heights = frames.map((frame) => parseFloat(frame.height));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
    expect(heights.at(-1)).toBe(0);
    const dip = heights.findIndex((height, index) => index > 0 && height < 1);
    expect(dip).toBeGreaterThan(0);
    // The hidden negative lobe of the spring is reflected into a visible
    // reopen of roughly the same magnitude as the expansion overshoot.
    expect(Math.max(...heights.slice(dip + 1))).toBeGreaterThan(1);
  });

  it("snapshots a controller mid-flight and clamps a finished one to the target", () => {
    const spring = M3_SPRING.resize;
    const controller = {
      animation: /** @type {any} */ ({ currentTime: 100 }),
      spring,
      tracks: { width: { from: 28, to: 63, velocity: 0 } },
      durationMs: spring.settleMs,
    };
    const mid = springSnapshot(controller, 100);
    expect(mid.width.value).toBeCloseTo(
      springStateAt(spring, controller.tracks.width, 0.1).value,
      6,
    );
    const done = springSnapshot(controller, spring.settleMs);
    expect(done.width).toEqual({ value: 63, velocity: 0 });
  });
});
