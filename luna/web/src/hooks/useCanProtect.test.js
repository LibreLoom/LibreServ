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
  it("skips /api/v1/connect/status and /api/v1/auth/status when seeded auth-status already provides connect_active", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      return jsonResponse({ connect_active: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["auth-status"], { has_admin: true, connect_active: true });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
    expect(called.some((u) => u.includes("/api/v1/auth/status"))).toBe(false);
  });

  it("skips /api/v1/connect/status and /api/v1/auth/status when two or more drives are present", async () => {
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
    expect(called.some((u) => u.includes("/api/v1/auth/status"))).toBe(false);
  });

  it("falls back to /api/v1/connect/status when auth-status omits connect_active and fewer than two drives exist", async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      if (u.endsWith("/api/v1/auth/status")) return jsonResponse({ has_admin: true });
      if (u.endsWith("/api/v1/connect/status")) return jsonResponse({ connect_active: true });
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

  it("refetches /api/v1/auth/status cleanly when auth-status is invalidated", async () => {
    let connectActive = false;
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      if (u.endsWith("/api/v1/auth/status")) return jsonResponse({ has_admin: true, connect_active: connectActive });
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["auth-status"], { has_admin: true, connect_active: false });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(false));
    connectActive = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["auth-status"] });
    });
    await waitFor(() => expect(result.current).toBe(true));
    expect(client.getQueryData(["auth-status"])).toEqual({ has_admin: true, connect_active: true });
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
  });

  it("honors fresher cached connect-status data without firing an extra request", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (String(url).endsWith("/api/v1/drives")) return jsonResponse([{ id: "d1" }]);
      return jsonResponse({ connect_active: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["auth-status"], { has_admin: true, connect_active: false }, { updatedAt: 1000 });
    client.setQueryData(["connect-status"], { state: "bound", connect_active: true }, { updatedAt: 2000 });
    const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);

    const { result } = renderHook(() => useCanProtect(true), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
    const called = fetchMock.mock.calls.map(([url]) => String(url));
    expect(called.some((u) => u.includes("/api/v1/connect/status"))).toBe(false);
  });
});
