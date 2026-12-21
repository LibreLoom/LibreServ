import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import HeaderCard from "./HeaderCard";

describe("HeaderCard auto-split", () => {
  /** @type {ResizeObserverCallback[]} */
  let observers = [];
  /** @type {{ clientWidth: number, scrollWidth: number }} */
  let defaultContainer;
  /** @type {{ clientWidth: number, scrollWidth: number }} */
  let defaultProbe;

  beforeEach(() => {
    observers = [];
    defaultContainer = { clientWidth: 900, scrollWidth: 900 };
    defaultProbe = { clientWidth: 200, scrollWidth: 200 };

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        if (this.getAttribute?.("data-slot")?.startsWith("header-card")) {
          return defaultContainer.clientWidth;
        }
        if (this.parentElement?.getAttribute?.("aria-hidden") === "true") {
          return defaultProbe.clientWidth;
        }
        return 800;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        if (this.parentElement?.getAttribute?.("aria-hidden") === "true") {
          return defaultProbe.scrollWidth;
        }
        if (this.getAttribute?.("data-slot")?.startsWith("header-card")) {
          return defaultContainer.scrollWidth;
        }
        return 800;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return 32;
      },
    });

    globalThis.ResizeObserver = class {
      /** @param {ResizeObserverCallback} cb */
      constructor(cb) {
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    // @ts-expect-error cleanup test polyfill
    delete HTMLElement.prototype.clientWidth;
    // @ts-expect-error cleanup test polyfill
    delete HTMLElement.prototype.scrollWidth;
    // @ts-expect-error cleanup test polyfill
    delete HTMLElement.prototype.offsetHeight;
  });

  it("keeps a single combined pill when title and chrome fit", async () => {
    vi.useFakeTimers();
    defaultContainer = { clientWidth: 900, scrollWidth: 900 };
    defaultProbe = { clientWidth: 200, scrollWidth: 200 };

    const { container } = render(
      <HeaderCard title="Home" rightContent={<span>OK</span>} />,
    );

    await act(async () => {
      vi.advanceTimersByTime(60);
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    expect(container.querySelector("[data-slot=header-card-combined]")).toBeTruthy();
    expect(container.querySelector("[data-slot=header-card-split]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Home" })).toBeTruthy();
  });

  it("splits into stacked cards when chrome does not fit the pill", async () => {
    vi.useFakeTimers();
    defaultContainer = { clientWidth: 280, scrollWidth: 280 };
    defaultProbe = { clientWidth: 500, scrollWidth: 500 };

    const { container } = render(
      <HeaderCard
        title="Hello there, long greeting"
        rightContent={<span>Everything looks good</span>}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(60);
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    expect(container.querySelector("[data-slot=header-card-split]")).toBeTruthy();
    expect(container.querySelector("[data-slot=header-card-combined]")).toBeNull();
    expect(screen.getByRole("heading", { name: "Hello there, long greeting" })).toBeTruthy();
    const splitRoot = container.querySelector("[data-slot=header-card-split]");
    expect(splitRoot?.className).toMatch(/\bgap-8\b/);
    expect(splitRoot?.textContent).toContain("Everything looks good");
    // Visible status card plus the aria-hidden measure probe.
    expect(screen.getAllByText("Everything looks good").length).toBeGreaterThanOrEqual(1);
  });

  it("skips a split side card whose element renders nothing", async () => {
    vi.useFakeTimers();
    defaultContainer = { clientWidth: 280, scrollWidth: 280 };
    defaultProbe = { clientWidth: 500, scrollWidth: 500 };

    /** Stands in for a chip that renders null (e.g. a tip with nothing to show). */
    function EmptyTip() {
      return null;
    }

    const { container } = render(
      <HeaderCard
        title="Hello there, long greeting"
        leftContent={<EmptyTip />}
        rightContent={<span>Everything looks good</span>}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(60);
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    const splitRoot = container.querySelector("[data-slot=header-card-split]");
    expect(splitRoot).toBeTruthy();
    // Title card + right card. The empty left slot must not add a third card.
    expect(splitRoot?.querySelectorAll("[data-slot=card]").length).toBe(2);
  });

  it("stays a single card when there is no side chrome", () => {
    const { container } = render(<HeaderCard title="Drives" />);
    expect(container.querySelector("[data-slot=header-card-combined]")).toBeTruthy();
    expect(container.querySelector("[data-slot=header-card-split]")).toBeNull();
    expect(container.querySelector("[aria-hidden=true]")).toBeNull();
  });

  it("clips the measure probe so it cannot widen page scroll", () => {
    const { container } = render(
      <HeaderCard title="Files" rightContent={<span>Search</span>} />,
    );
    const probe = container.querySelector("[data-slot=header-card-probe]");
    expect(probe).toBeTruthy();
    expect(probe?.className).toMatch(/\bw-0\b/);
    expect(probe?.className).toMatch(/overflow-hidden/);
    expect(container.querySelector("[data-slot=header-card-combined]")?.className).toMatch(
      /overflow-x-hidden/,
    );
  });

  it("slides the title to its new place when a side item disappears", async () => {
    vi.useFakeTimers();
    const animate = vi.fn();
    HTMLElement.prototype.animate = animate;
    let titleLeft = 300;
    const rectOf = (el) =>
      el.tagName === "H1"
        ? { left: titleLeft, top: 0, width: 100, right: titleLeft + 100, bottom: 0, height: 0 }
        : { left: 0, top: 0, width: 900, right: 900, bottom: 0, height: 0 };
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(/** @this {HTMLElement} */ function () {
      return /** @type {any} */ (rectOf(this));
    });

    const { rerender } = render(
      <HeaderCard title="Home" leftContent={<span data-header-item>Tip</span>} rightContent={<span>OK</span>} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(60);
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });
    expect(animate).not.toHaveBeenCalled();

    titleLeft = 200;
    rerender(<HeaderCard title="Home" leftContent={<span>Tip</span>} rightContent={<span>OK</span>} />);
    await act(async () => {
      observers.forEach((cb) => cb([], /** @type {ResizeObserver} */ ({})));
    });

    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0][0][0].transform).toBe("translate(100px, 0px)");
    spy.mockRestore();
    delete HTMLElement.prototype.animate;
  });
});
