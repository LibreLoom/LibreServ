import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePresence } from "./usePresence.js";
import { PRESENCE_SLACK_MS } from "./index.js";

afterEach(() => {
  vi.useRealTimers();
  delete document.documentElement.dataset.motion;
  vi.unstubAllGlobals();
});

function setReducedMotion(reduced) {
  vi.stubGlobal("matchMedia", (query) => ({
    matches: query.includes("prefers-reduced-motion") ? reduced : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("usePresence", () => {
  it("opens immediately and keeps a surface mounted through its exit", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ open }) => usePresence(open, { exit: 150 }), {
      initialProps: { open: true },
    });

    expect(result.current).toMatchObject({ present: true, state: "open" });

    rerender({ open: false });
    expect(result.current).toMatchObject({ present: true, state: "closed" });

    act(() => {
      vi.advanceTimersByTime(150 + PRESENCE_SLACK_MS - 1);
    });
    expect(result.current.present).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.present).toBe(false);
  });

  it("reopens during the exit without unmounting or restarting from closed", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ open }) => usePresence(open, { exit: 150 }), {
      initialProps: { open: true },
    });

    rerender({ open: false });
    expect(result.current.state).toBe("closed");

    rerender({ open: true });
    expect(result.current).toMatchObject({ present: true, state: "open" });

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.present).toBe(true);
  });

  it("unmounts on close when motion is off", () => {
    document.documentElement.dataset.motion = "off";
    const { result, rerender } = renderHook(({ open }) => usePresence(open, { exit: 150 }), {
      initialProps: { open: true },
    });

    rerender({ open: false });
    expect(result.current).toMatchObject({ present: false, state: "closed" });
  });

  it("unmounts on close when the person prefers reduced motion", () => {
    setReducedMotion(true);
    const { result, rerender } = renderHook(({ open }) => usePresence(open, { exit: 150 }), {
      initialProps: { open: true },
    });

    rerender({ open: false });
    expect(result.current).toMatchObject({ present: false, state: "closed" });
  });
});
