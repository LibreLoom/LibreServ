import { describe, expect, it } from "vitest";
import { canProtect } from "./canProtect";

describe("canProtect", () => {
  it("is false with one drive and no offsite backup", () => {
    expect(canProtect({ driveCount: 1, offsiteBackupConnected: false })).toBe(false);
  });

  it("is true with two drives (logical or, not bitwise)", () => {
    expect(canProtect({ driveCount: 2, offsiteBackupConnected: false })).toBe(true);
    // Bitwise | with booleans is a common footgun; assert || semantics.
    expect(canProtect({ driveCount: 0, offsiteBackupConnected: true })).toBe(true);
    expect(canProtect({ driveCount: 2, offsiteBackupConnected: true })).toBe(true);
  });

  it("is true with one drive when offsite backup is connected", () => {
    expect(canProtect({ driveCount: 1, offsiteBackupConnected: true })).toBe(true);
  });
});
