import { describe, expect, it } from "vitest";
import { connectState, isConnectBound } from "./connectState.js";

describe("Connect UI state", () => {
  it("uses the reported binding, never the presence of a device token", () => {
    expect(connectState({ paired: false, device_token_set: true })).toBe("unbound");
    expect(isConnectBound({ paired: false, connect_active: true, device_token_set: true })).toBe(false);
    expect(isConnectBound({ paired: true, connect_active: true })).toBe(true);
  });

  it("keeps revoked ahead of a stale paired flag", () => {
    expect(connectState({ paired: true, state: "revoked" })).toBe("revoked");
    expect(connectState({ state: "revoked", revoked: true })).toBe("revoked");
    expect(isConnectBound({ paired: true, state: "revoked" })).toBe(false);
  });

  it("ignores a stale unbind_pending field", () => {
    expect(connectState({ paired: true, unbind_pending: true })).toBe("bound");
    expect(connectState({ paired: false, unbind_pending: true, state: "unbound" })).toBe("unbound");
    expect(connectState({ state: "revoked", revoked: true, unbind_pending: true })).toBe("revoked");
  });

  it("does not call a binding active when Luna reports no working credential", () => {
    expect(isConnectBound({ paired: true, connect_active: false })).toBe(false);
  });
});
