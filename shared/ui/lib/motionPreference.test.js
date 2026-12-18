import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyMotionPreference,
  isMotionEnabled,
  motionIsInstant,
  setMotionEnabled,
} from "./motionPreference.js";

describe("motionPreference", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.motion;
  });

  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.motion;
  });

  it("is enabled by default", () => {
    expect(isMotionEnabled()).toBe(true);
    expect(motionIsInstant()).toBe(false);
  });

  it("persists the choice and mirrors it onto the document", () => {
    setMotionEnabled(false);
    expect(isMotionEnabled()).toBe(false);
    expect(motionIsInstant()).toBe(true);
    expect(document.documentElement.dataset.motion).toBe("off");

    setMotionEnabled(true);
    expect(isMotionEnabled()).toBe(true);
    expect(motionIsInstant()).toBe(false);
    expect(document.documentElement.dataset.motion).toBeUndefined();
  });

  it("applies a saved choice to the document", () => {
    localStorage.setItem("motion-enabled", "false");
    applyMotionPreference();
    expect(document.documentElement.dataset.motion).toBe("off");
    expect(motionIsInstant()).toBe(true);
  });
});
