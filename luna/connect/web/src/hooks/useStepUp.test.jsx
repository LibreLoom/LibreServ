import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useStepUp } from "./useStepUp.js";
import { getStepUp } from "../lib/stepUp.js";

vi.mock("../lib/stepUp.js", () => ({
  getStepUp: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useStepUp", () => {
  it("starts unconfirmed and becomes confirmed from the status answer", async () => {
    const expires = Math.floor(Date.now() / 1000) + 1800;
    getStepUp.mockResolvedValue({ stepped_up: true, expires_at: expires });
    const { result } = renderHook(() => useStepUp());
    await waitFor(() => expect(result.current.steppedUp).toBe(true));
    expect(result.current.expiresAt).toBe(expires);
  });

  it("drops to unconfirmed when the session has ended", async () => {
    const expires = Math.floor(Date.now() / 1000) + 1800;
    getStepUp.mockResolvedValueOnce({ stepped_up: true, expires_at: expires });
    const { result } = renderHook(() => useStepUp());
    await waitFor(() => expect(result.current.steppedUp).toBe(true));

    getStepUp.mockRejectedValueOnce(Object.assign(new Error("Sign in to continue."), { status: 401 }));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.steppedUp).toBe(false);
  });
});
