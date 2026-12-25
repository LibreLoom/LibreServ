import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MD_UP_QUERY, useIsMdUp } from "./useIsMdUp.js";

function Probe() {
  const isMdUp = useIsMdUp();
  return <span>{isMdUp ? "desktop" : "phone"}</span>;
}

/**
 * Stubs window.matchMedia for MD_UP_QUERY and returns a setter that fires
 * change listeners as if the viewport crossed 768px.
 *
 * @param {boolean} initial
 */
function stubViewport(initial) {
  let matches = initial;
  /** @type {Set<(event: any) => void>} */
  const listeners = new Set();

  vi.spyOn(window, "matchMedia").mockImplementation((query) => /** @type {any} */ ({
    get matches() {
      return query === MD_UP_QUERY ? matches : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_type, cb) => {
      if (query === MD_UP_QUERY) listeners.add(cb);
    },
    removeEventListener: (_type, cb) => {
      listeners.delete(cb);
    },
    addListener: (cb) => {
      if (query === MD_UP_QUERY) listeners.add(cb);
    },
    removeListener: (cb) => {
      listeners.delete(cb);
    },
    dispatchEvent: () => false,
  }));

  return (/** @type {boolean} */ next) => {
    matches = next;
    act(() => {
      for (const cb of listeners) cb({ matches: next, media: MD_UP_QUERY });
    });
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useIsMdUp", () => {
  it("treats the default test environment as desktop", () => {
    render(<Probe />);
    expect(screen.getByText("desktop")).toBeInTheDocument();
  });

  it("returns false below 768px and updates when the viewport crosses the breakpoint", () => {
    const setDesktop = stubViewport(false);
    render(<Probe />);
    expect(screen.getByText("phone")).toBeInTheDocument();

    setDesktop(true);
    expect(screen.getByText("desktop")).toBeInTheDocument();

    setDesktop(false);
    expect(screen.getByText("phone")).toBeInTheDocument();
  });
});
