import { createElement } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDrives, recordRecent } from "../lib/api.js";
import { readRecentItems } from "../lib/recentItems.js";
import useRecentItemsTracker from "./useRecentItemsTracker.js";

vi.mock("../context/AuthContext.jsx", () => ({
  useAuth: () => ({ user: { username: "max" } }),
}));

vi.mock("../lib/api.js", () => ({
  getDrives: vi.fn(),
  recordRecent: vi.fn(),
}));

function useHarness() {
  useRecentItemsTracker();
  return { navigate: useNavigate(), location: useLocation() };
}

function setup(initialPath = "/files/d1?path=Docs") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue();
  const wrapper = ({ children }) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(MemoryRouter, { initialEntries: [initialPath] }, children),
    );
  const rendered = renderHook(useHarness, { wrapper });
  return { queryClient, invalidate, ...rendered };
}

async function settle() {
  await act(async () => {});
}

function go(result, to) {
  act(() => result.current.navigate(to));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  window.localStorage.clear();
  vi.mocked(getDrives).mockResolvedValue([]);
  vi.mocked(recordRecent).mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useRecentItemsTracker", () => {
  it("records locally right away and posts to the server after the delay", async () => {
    const { invalidate } = setup();
    await settle();

    expect(readRecentItems("max")).toMatchObject([
      { kind: "folder", driveId: "d1", path: "Docs" },
    ]);
    expect(recordRecent).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1499));
    expect(recordRecent).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(recordRecent).toHaveBeenCalledWith({ kind: "folder", driveId: "d1", path: "Docs" });

    await settle();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["recents"] });
  });

  it("coalesces rapid browsing into one write for the latest item", async () => {
    const { result, invalidate } = setup();
    await settle();

    act(() => vi.advanceTimersByTime(500));
    go(result, "/files/d1?path=Photos");
    await settle();
    act(() => vi.advanceTimersByTime(500));
    go(result, "/files/d1?path=Music");
    await settle();

    act(() => vi.advanceTimersByTime(1499));
    expect(recordRecent).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(recordRecent).toHaveBeenCalledTimes(1);
    expect(recordRecent).toHaveBeenCalledWith({ kind: "folder", driveId: "d1", path: "Music" });

    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(readRecentItems("max").map((item) => item.path)).toEqual(["Music", "Photos", "Docs"]);
  });

  it("flushes the pending post immediately when leaving a recent route", async () => {
    const { result } = setup();
    await settle();
    expect(recordRecent).not.toHaveBeenCalled();

    go(result, "/");
    expect(recordRecent).toHaveBeenCalledTimes(1);
    expect(recordRecent).toHaveBeenCalledWith({ kind: "folder", driveId: "d1", path: "Docs" });
    await settle();

    act(() => vi.advanceTimersByTime(5000));
    expect(recordRecent).toHaveBeenCalledTimes(1);
  });

  it("flushes the pending post on unmount and leaves no timer behind", async () => {
    const { unmount } = setup();
    await settle();
    expect(recordRecent).not.toHaveBeenCalled();

    unmount();
    expect(recordRecent).toHaveBeenCalledTimes(1);
    expect(recordRecent).toHaveBeenCalledWith({ kind: "folder", driveId: "d1", path: "Docs" });
    await settle();

    act(() => vi.advanceTimersByTime(5000));
    expect(recordRecent).toHaveBeenCalledTimes(1);
  });

  it("does not repost when revisiting the same item", async () => {
    const { result } = setup();
    await settle();
    act(() => vi.advanceTimersByTime(1500));
    await settle();
    expect(recordRecent).toHaveBeenCalledTimes(1);

    go(result, "/files/d1?path=Docs#main-content");
    await settle();
    act(() => vi.advanceTimersByTime(5000));
    await settle();
    expect(recordRecent).toHaveBeenCalledTimes(1);
  });

  it("updates only the local label when drives arrive later and keeps the original timer", async () => {
    const { queryClient } = setup();
    await settle();
    act(() => vi.advanceTimersByTime(1000));

    act(() => {
      queryClient.setQueryData(["drives"], [{ id: "d1", label: "Documents" }]);
    });
    await settle();
    expect(readRecentItems("max")[0]).toMatchObject({ path: "Docs", driveLabel: "Documents" });
    expect(recordRecent).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(500));
    expect(recordRecent).toHaveBeenCalledTimes(1);
    await settle();
    expect(recordRecent).toHaveBeenCalledWith({ kind: "folder", driveId: "d1", path: "Docs" });
  });

  it("does not invalidate recents for a stale post after a newer one", async () => {
    /** @type {(value?: unknown) => void} */
    let resolveFirst = () => {};
    /** @type {(value?: unknown) => void} */
    let resolveSecond = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise((resolve) => {
      resolveSecond = resolve;
    });
    vi.mocked(recordRecent)
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);
    const { result, invalidate } = setup();
    await settle();

    act(() => vi.advanceTimersByTime(1500));
    expect(recordRecent).toHaveBeenCalledTimes(1);

    go(result, "/files/d1?path=Photos");
    await settle();
    act(() => vi.advanceTimersByTime(1500));
    expect(recordRecent).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond({});
    });
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({});
    });
    await settle();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("keeps the local copy when the server post fails", async () => {
    vi.mocked(recordRecent).mockRejectedValueOnce(new Error("offline"));
    const { invalidate } = setup();
    await settle();

    act(() => vi.advanceTimersByTime(1500));
    await settle();
    expect(recordRecent).toHaveBeenCalledTimes(1);
    expect(readRecentItems("max")).toHaveLength(1);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
