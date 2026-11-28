import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import useRevealWhenSettled from "./useRevealWhenSettled.js";

describe("useRevealWhenSettled", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("is ready at once, without an entrance, when everything is already settled", () => {
    const { result } = renderHook(() => useRevealWhenSettled(true));
    expect(result.current).toEqual({ ready: true, waited: false });
  });

  it("reveals when the reads settle and stays revealed", () => {
    const { result, rerender } = renderHook(({ settled }) => useRevealWhenSettled(settled), {
      initialProps: { settled: false },
    });
    expect(result.current).toEqual({ ready: false, waited: true });
    rerender({ settled: true });
    expect(result.current.ready).toBe(true);
    rerender({ settled: false });
    expect(result.current.ready).toBe(true);
  });

  it("gives up waiting after the cap", () => {
    const { result } = renderHook(() => useRevealWhenSettled(false, 500));
    expect(result.current.ready).toBe(false);
    act(() => vi.advanceTimersByTime(500));
    expect(result.current.ready).toBe(true);
  });
});
