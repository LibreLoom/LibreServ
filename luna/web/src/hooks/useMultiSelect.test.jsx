import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import useMultiSelect, { photoSelectionKey } from "./useMultiSelect.js";

const photos = [
  { drive_id: "a", path: "1.jpg" },
  { drive_id: "a", path: "2.jpg" },
  { drive_id: "a", path: "3.jpg" },
];

describe("useMultiSelect", () => {
  it("enters select mode on toggle and tracks selection", () => {
    const { result } = renderHook(() => useMultiSelect({ items: photos }));
    expect(result.current.selectMode).toBe(false);

    act(() => result.current.toggle(photos[0]));
    expect(result.current.selectMode).toBe(true);
    expect(result.current.selectedCount).toBe(1);
    expect(result.current.isSelected(photos[0])).toBe(true);
  });

  it("supports shift-range selection across items in view", () => {
    const { result } = renderHook(() => useMultiSelect({ items: photos }));
    act(() => result.current.toggle(photos[0]));
    act(() => result.current.toggle(photos[2], { range: true }));
    expect(result.current.selectedCount).toBe(3);
    expect([...result.current.selected]).toEqual([
      photoSelectionKey(photos[0]),
      photoSelectionKey(photos[1]),
      photoSelectionKey(photos[2]),
    ]);
  });

  it("resolves bulk actions in view order even when items were picked in reverse", () => {
    const { result } = renderHook(() => useMultiSelect({ items: photos }));
    act(() => result.current.toggle(photos[2]));
    act(() => result.current.toggle(photos[0]));
    expect(result.current.getSelectedItems()).toEqual([photos[0], photos[2]]);
  });

  it("looks up photo positions after a list reorder", () => {
    const { result, rerender } = renderHook(({ items }) => useMultiSelect({ items }), {
      initialProps: { items: photos },
    });
    const key = photoSelectionKey(photos[0]);
    expect(result.current.indexOfKey(key)).toBe(0);
    rerender({ items: [photos[2], photos[1], photos[0]] });
    expect(result.current.indexOfKey(key)).toBe(2);
    rerender({ items: photos.slice(1) });
    expect(result.current.indexOfKey(key)).toBe(-1);
  });

  it("clears on exit and selectAllInView fills the set", () => {
    const { result } = renderHook(() => useMultiSelect({ items: photos }));
    act(() => result.current.selectAllInView());
    expect(result.current.selectedCount).toBe(3);
    act(() => result.current.exit());
    expect(result.current.selectMode).toBe(false);
    expect(result.current.selectedCount).toBe(0);
  });

  it("indexes only appended items and keeps callbacks stable", () => {
    const page2 = [
      { drive_id: "a", path: "4.jpg" },
      { drive_id: "a", path: "5.jpg" },
    ];
    const { result, rerender } = renderHook(
      ({ items, appended }) => useMultiSelect({ items, appended }),
      { initialProps: { items: photos, appended: false } },
    );
    const { indexOfKey, toggle, getSelectedItems, selectAllInView } = result.current;

    rerender({ items: [...photos, ...page2], appended: true });
    expect(result.current.indexOfKey).toBe(indexOfKey);
    expect(result.current.toggle).toBe(toggle);
    expect(result.current.getSelectedItems).toBe(getSelectedItems);
    expect(result.current.selectAllInView).toBe(selectAllInView);
    expect(result.current.indexOfKey(photoSelectionKey(page2[1]))).toBe(4);

    act(() => result.current.toggle(photos[0]));
    act(() => result.current.toggle(page2[1], { range: true }));
    expect(result.current.getSelectedItems()).toEqual([...photos, ...page2]);
    act(() => result.current.exit());
    act(() => result.current.selectAllInView());
    expect(result.current.selectedCount).toBe(5);
  });

  it("rebuilds when the list changes without an append signal", () => {
    const { result, rerender } = renderHook(
      ({ items }) => useMultiSelect({ items }),
      { initialProps: { items: photos } },
    );
    act(() => result.current.toggle(photos[2]));
    const replacement = [{ drive_id: "a", path: "3.jpg" }, photos[0]];
    rerender({ items: replacement });
    expect(result.current.indexOfKey(photoSelectionKey(photos[0]))).toBe(1);
    expect(result.current.getSelectedItems()).toEqual([photos[0]]);
  });
});
