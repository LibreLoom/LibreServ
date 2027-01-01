import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterPageReady } from "./afterPageReady.js";

function createMockQueryClient(initialFetching = 0) {
  let fetching = initialFetching;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const unsubscribeSpies = [];
  return {
    setFetching(count, { notify = true } = {}) {
      fetching = count;
      if (notify) {
        for (const cb of [...listeners]) cb();
      }
    },
    listenerCount() {
      return listeners.size;
    },
    unsubscribeCount() {
      return unsubscribeSpies.filter((spy) => spy.mock.calls.length > 0).length;
    },
    isFetching() {
      return fetching;
    },
    getQueryCache() {
      return {
        subscribe(cb) {
          listeners.add(cb);
          const unsub = vi.fn(() => {
            listeners.delete(cb);
          });
          unsubscribeSpies.push(unsub);
          return unsub;
        },
      };
    },
  };
}

describe("afterPageReady", () => {
  /** @type {Map<number, FrameRequestCallback>} */
  let rafQueue;
  let nextRafId;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    rafQueue = new Map();
    nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal("requestIdleCallback", (cb) => setTimeout(cb, 0));
    vi.stubGlobal("cancelIdleCallback", (id) => clearTimeout(id));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function flushFrame() {
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of callbacks) cb(performance.now());
  }

  it("waits for a painted frame and the idle quiet window before running", () => {
    const client = createMockQueryClient(0);
    const fn = vi.fn();

    afterPageReady(client, fn, { quietMs: 500 });

    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();

    flushFrame();
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(400);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(client.listenerCount()).toBe(0);
  });

  it("waits until in-flight queries finish before scheduling idle work", () => {
    const client = createMockQueryClient(2);
    const fn = vi.fn();

    afterPageReady(client, fn, { quietMs: 500 });
    flushFrame();
    vi.advanceTimersByTime(2000);
    expect(fn).not.toHaveBeenCalled();
    expect(client.listenerCount()).toBe(1);

    client.setFetching(1);
    vi.advanceTimersByTime(2000);
    expect(fn).not.toHaveBeenCalled();

    client.setFetching(0);
    vi.advanceTimersByTime(400);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(client.listenerCount()).toBe(0);
  });

  it("defers when a new fetch starts before the idle window finishes", () => {
    const client = createMockQueryClient(0);
    const fn = vi.fn();

    afterPageReady(client, fn, { quietMs: 500 });
    flushFrame();
    vi.advanceTimersByTime(300);
    expect(fn).not.toHaveBeenCalled();

    client.setFetching(1);
    vi.advanceTimersByTime(2000);
    expect(fn).not.toHaveBeenCalled();

    client.setFetching(0);
    vi.advanceTimersByTime(400);
    expect(fn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(150);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("re-checks isFetching right before running if a fetch starts without notification", () => {
    const client = createMockQueryClient(0);
    const fn = vi.fn();

    afterPageReady(client, fn, { quietMs: 500 });
    flushFrame();
    vi.advanceTimersByTime(200);

    client.setFetching(1, { notify: false });
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();

    client.setFetching(0);
    vi.advanceTimersByTime(600);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("cleans up cleanly when cancelled before paint, after paint, or while fetching", () => {
    const client1 = createMockQueryClient(0);
    const fn1 = vi.fn();
    const cancel1 = afterPageReady(client1, fn1, { quietMs: 500 });
    cancel1();
    flushFrame();
    vi.advanceTimersByTime(2000);
    expect(fn1).not.toHaveBeenCalled();
    expect(client1.listenerCount()).toBe(0);

    const client2 = createMockQueryClient(1);
    const fn2 = vi.fn();
    const cancel2 = afterPageReady(client2, fn2, { quietMs: 500 });
    flushFrame();
    vi.advanceTimersByTime(10);
    expect(client2.listenerCount()).toBe(1);
    cancel2();
    expect(client2.listenerCount()).toBe(0);
    client2.setFetching(0);
    vi.advanceTimersByTime(2000);
    expect(fn2).not.toHaveBeenCalled();

    const client3 = createMockQueryClient(0);
    const fn3 = vi.fn();
    const cancel3 = afterPageReady(client3, fn3, { quietMs: 500 });
    flushFrame();
    vi.advanceTimersByTime(100);
    cancel3();
    vi.advanceTimersByTime(2000);
    expect(fn3).not.toHaveBeenCalled();
    expect(client3.listenerCount()).toBe(0);
  });

  it("works without a queryClient", () => {
    const fn = vi.fn();
    afterPageReady(null, fn, { quietMs: 200 });
    flushFrame();
    vi.advanceTimersByTime(250);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
