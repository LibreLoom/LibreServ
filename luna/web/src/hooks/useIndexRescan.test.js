import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import useIndexRescan from "./useIndexRescan.js";

function renderRescan() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useIndexRescan(), {
    wrapper: ({ children }) => (
      <ToastProvider>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </ToastProvider>
    ),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useIndexRescan", () => {
  it("keeps one rescan identity across renders and POSTs to each drive", async () => {
    const fetchMock = vi.fn(async (/** @type {string} */ _url) => new Response("{}", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { result, rerender } = renderRescan();
    const first = result.current.rescan;
    rerender();
    expect(result.current.rescan).toBe(first);
    await act(async () => {
      result.current.rescan(["d1", "d2"]);
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/v1/drives/d1/rescan",
      "/api/v1/drives/d2/rescan",
    ]);
  });
});
