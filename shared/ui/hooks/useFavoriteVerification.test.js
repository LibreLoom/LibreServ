import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useFavoriteVerification } from "./useFavoriteVerification.js";

function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useFavoriteVerification", () => {
  it("keeps the heart in orbit until the backend promise resolves, then celebrates", async () => {
    const request = deferred();
    const onToggle = vi.fn(() => request.promise);
    const { result, rerender } = renderHook(
      ({ favorited }) => useFavoriteVerification({ favorited, onToggle, identity: "a" }),
      { initialProps: { favorited: false } },
    );

    expect(result.current.phase).toBe("rest");
    expect(result.current.displayFavorited).toBe(false);

    /** @type {Promise<boolean> | undefined} */
    let first;
    act(() => {
      first = result.current.toggle();
    });
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(result.current.phase).toBe("saving");
    expect(result.current.displayFavorited).toBe(true);
    expect(result.current.pending).toBe(true);

    // A second press while the request is open does not start another one.
    act(() => {
      result.current.toggle();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender({ favorited: true });
    await act(async () => {
      request.resolve();
      await first;
    });

    expect(result.current.phase).toBe("saved");
    expect(result.current.displayFavorited).toBe(true);
    expect(result.current.pending).toBe(false);
  });

  it("keeps an unfavorite unsettled until the backend removes it", async () => {
    const request = deferred();
    const onToggle = vi.fn(() => request.promise);
    const { result, rerender } = renderHook(
      ({ favorited }) => useFavoriteVerification({ favorited, onToggle, identity: "a" }),
      { initialProps: { favorited: true } },
    );

    /** @type {Promise<boolean> | undefined} */
    let first;
    act(() => {
      first = result.current.toggle();
    });
    expect(onToggle).toHaveBeenCalledWith(false);
    expect(result.current.phase).toBe("removing");
    expect(result.current.displayFavorited).toBe(false);

    rerender({ favorited: false });
    await act(async () => {
      request.resolve();
      await first;
    });

    expect(result.current.phase).toBe("removed");
    expect(result.current.displayFavorited).toBe(false);
  });

  it("recoils to the confirmed state when the backend rejects the change", async () => {
    const request = deferred();
    const onToggle = vi.fn(() => request.promise);
    const { result } = renderHook(
      () => useFavoriteVerification({ favorited: false, onToggle, identity: "a" }),
    );

    /** @type {Promise<boolean> | undefined} */
    let first;
    act(() => {
      first = result.current.toggle();
    });
    await act(async () => {
      request.reject(new Error("nope"));
      await first;
    });

    expect(result.current.phase).toBe("save-rejected");
    expect(result.current.displayFavorited).toBe(false);
    expect(result.current.pending).toBe(false);

    // A rejected attempt can be tried again.
    /** @type {Promise<boolean> | undefined} */
    let second;
    onToggle.mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      second = result.current.toggle();
    });
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(result.current.phase).toBe("saving");
    void second;
  });

  it("starts a new subject at rest and ignores the old subject's late result", async () => {
    const request = deferred();
    const onToggle = vi.fn(() => request.promise);
    const { result, rerender } = renderHook(
      ({ favorited, identity }) => useFavoriteVerification({ favorited, onToggle, identity }),
      { initialProps: { favorited: false, identity: "a" } },
    );

    act(() => {
      result.current.toggle();
    });
    expect(result.current.phase).toBe("saving");

    rerender({ favorited: true, identity: "b" });
    expect(result.current.phase).toBe("rest");
    expect(result.current.displayFavorited).toBe(true);

    await act(async () => {
      request.resolve();
      await Promise.resolve();
    });
    expect(result.current.phase).toBe("rest");
    expect(result.current.displayFavorited).toBe(true);
  });

  it("returns to rest when the confirmed prop changes after a result", async () => {
    const onToggle = vi.fn(async () => {});
    const { result, rerender } = renderHook(
      ({ favorited }) => useFavoriteVerification({ favorited, onToggle, identity: "a" }),
      { initialProps: { favorited: false } },
    );

    await act(async () => {
      await result.current.toggle();
    });
    expect(result.current.phase).toBe("saved");

    rerender({ favorited: true });
    expect(result.current.phase).toBe("saved");

    rerender({ favorited: false });
    expect(result.current.phase).toBe("rest");
    expect(result.current.displayFavorited).toBe(false);
  });

  it("does nothing without a toggle callback", async () => {
    const { result } = renderHook(
      () => useFavoriteVerification({ favorited: false, identity: "a" }),
    );
    await expect(result.current.toggle()).resolves.toBe(false);
    expect(result.current.phase).toBe("rest");
  });
});
