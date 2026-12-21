import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import useSnapshotList from "./useSnapshotList.js";

const keyOf = (item) => item.key;

function photo(key, extra = {}) {
  return { key, name: `${key}.jpg`, ...extra };
}

describe("useSnapshotList", () => {
  it("follows the live list while inactive", () => {
    const first = [photo("a"), photo("b")];
    const { result, rerender } = renderHook(
      ({ items }) => useSnapshotList(items, false, keyOf),
      { initialProps: { items: first } },
    );
    expect(result.current).toBe(first);

    const next = [photo("c"), photo("a")];
    rerender({ items: next });
    expect(result.current).toBe(next);
  });

  it("keeps the order and membership from when it became active", () => {
    const { result, rerender } = renderHook(
      ({ items, active }) => useSnapshotList(items, active, keyOf),
      { initialProps: { items: [photo("a"), photo("b")], active: true } },
    );
    const opened = result.current;

    // A new photo arrives at the top and another at the end.
    rerender({ items: [photo("new"), photo("a"), photo("b"), photo("late")], active: true });

    expect(result.current).not.toBe(opened);
    expect(result.current.map(keyOf)).toEqual(["a", "b"]);
  });

  it("takes the latest version of each item without reordering", () => {
    const a = photo("a");
    const b = photo("b");
    const { result, rerender } = renderHook(
      ({ items, active }) => useSnapshotList(items, active, keyOf),
      { initialProps: { items: [a, b], active: true } },
    );

    const favorited = photo("a", { favorited: true });
    rerender({ items: [photo("new"), favorited, b], active: true });

    expect(result.current[0]).toBe(favorited);
    expect(result.current[1]).toBe(b);
  });

  it("keeps the latest live version of an item that later leaves the list", () => {
    const a = photo("a");
    const b = photo("b");
    const { result, rerender } = renderHook(
      ({ items }) => useSnapshotList(items, true, keyOf),
      { initialProps: { items: [a, b] } },
    );

    const favorited = photo("a", { favorited: true });
    rerender({ items: [favorited, b] });
    expect(result.current[0]).toBe(favorited);

    // The photo was unfavorited out of the Favorites list: it is gone from the
    // live items, but the viewer still shows the last confirmed version.
    rerender({ items: [b] });
    expect(result.current[0]).toBe(favorited);
    expect(result.current[1]).toBe(b);
  });

  it("takes a fresh snapshot the next time it becomes active", () => {
    const { result, rerender } = renderHook(
      ({ items, active }) => useSnapshotList(items, active, keyOf),
      { initialProps: { items: [photo("a")], active: true } },
    );

    rerender({ items: [photo("new"), photo("a")], active: false });
    rerender({ items: [photo("new"), photo("a")], active: true });

    expect(result.current.map(keyOf)).toEqual(["new", "a"]);
  });

  it("keeps a snapshot item that is no longer in the live list", () => {
    const gone = photo("gone");
    const { result, rerender } = renderHook(
      ({ items, active }) => useSnapshotList(items, active, keyOf),
      { initialProps: { items: [gone, photo("a")], active: true } },
    );

    rerender({ items: [photo("a")], active: true });

    expect(result.current.map(keyOf)).toEqual(["gone", "a"]);
    expect(result.current[0]).toBe(gone);
  });
});
