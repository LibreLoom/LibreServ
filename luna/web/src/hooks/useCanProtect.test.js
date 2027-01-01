import { createElement } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import useCanProtect from "./useCanProtect.js";

/** @param {unknown} body */
function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useCanProtect", () => {
  it("skips /api/v1/connect/status when bootstrap already provided connect_active", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      return jsonResponse({ connect_active: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["connect-active"], true);
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
  });

  it("skips /api/v1/connect/status when two or more drives are present", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }, { id: "d2" }]);
      return jsonResponse({ connect_active: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
  });

  it("falls back to /api/v1/connect/status when connect_active is unknown and fewer than two drives exist", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      if (String(url).endsWith("/api/v1/connect/status")) return jsonResponse({ connect_active: true });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(true);
  });

  it("reacts when cached auth-status updates connect_active", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      return jsonResponse({ connect_active: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["auth-status"], { has_admin: true, connect_active: false });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(false));
    act(() => {
      client.setQueryData(["auth-status"], { has_admin: true, connect_active: true });
    });
    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
  });
});
