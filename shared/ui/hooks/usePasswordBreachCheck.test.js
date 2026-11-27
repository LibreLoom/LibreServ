import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import usePasswordBreachCheck, { BREACHED_PASSWORD_MESSAGE } from "./usePasswordBreachCheck.js";

const GOOD = "correct-horse-battery-9";

describe("usePasswordBreachCheck", () => {
  it("reports a breached password with the server's words", async () => {
    const check = vi.fn().mockResolvedValue({ status: "breached", message: "Nope." });
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    let verdict;
    await act(async () => {
      verdict = await result.current.run(GOOD);
    });
    expect(verdict).toBe("breached");
    expect(result.current.breachMessageFor(GOOD)).toBe("Nope.");
  });

  it("falls back to the shared wording when the server sends none", async () => {
    const check = vi.fn().mockResolvedValue({ status: "breached" });
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    await act(async () => {
      await result.current.run(GOOD);
    });
    expect(result.current.breachMessageFor(GOOD)).toBe(BREACHED_PASSWORD_MESSAGE);
  });

  it("hides the verdict as soon as the password changes", async () => {
    const check = vi.fn().mockResolvedValue({ status: "breached" });
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    await act(async () => {
      await result.current.run(GOOD);
    });
    expect(result.current.breachMessageFor(GOOD + "x")).toBe("");
    expect(result.current.statusFor(GOOD + "x")).toBeNull();
  });

  it("does not ask about passwords the form rejects anyway", async () => {
    const check = vi.fn();
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    let verdict;
    await act(async () => {
      verdict = await result.current.run("short1");
    });
    expect(verdict).toBe("skipped");
    expect(check).not.toHaveBeenCalled();
  });

  it("treats a failing check as unavailable and never blocks", async () => {
    const check = vi.fn().mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    let verdict;
    await act(async () => {
      verdict = await result.current.run(GOOD);
    });
    expect(verdict).toBe("unavailable");
    expect(result.current.breachMessageFor(GOOD)).toBe("");
  });

  it("remembers a definite answer but retries an unavailable one", async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValueOnce({ status: "clean" });
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    await act(async () => {
      await result.current.run(GOOD);
    });
    await act(async () => {
      await result.current.run(GOOD);
    });
    await act(async () => {
      await result.current.run(GOOD);
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(result.current.statusFor(GOOD)).toBe("clean");
  });

  it("ignores an answer that arrives after the check was cleared", async () => {
    let resolve;
    const check = vi.fn(() => new Promise((r) => (resolve = r)));
    const { result } = renderHook(() => usePasswordBreachCheck(check));
    let pending;
    act(() => {
      pending = result.current.run(GOOD);
    });
    act(() => result.current.clear());
    await act(async () => {
      resolve({ status: "breached" });
      await pending;
    });
    expect(result.current.breachMessageFor(GOOD)).toBe("");
  });
});
