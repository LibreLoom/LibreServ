import { createElement } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import useConnectActive, { useConnectStatus, useDeviceTokenSet } from "./useConnectActive.js";

/** @param {unknown} body @param {number} [status] */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Answers /api/v1/auth/status with one body on every request. */
function stubStatus(body, status = 200) {
  const fetchMock = vi.fn(async () => jsonResponse(body, status));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

let client;

/** @param {() => any} hook */
function renderWithQuery(hook) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);
  return renderHook(hook, { wrapper });
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("useConnectStatus", () => {
  it("maps connect_active, connect_managed, connect_state and device_token_set from one status read", async () => {
    const fetchMock = stubStatus({
      has_admin: true,
      connect_active: true,
      connect_managed: true,
      connect_state: "bound",
      device_token_set: true,
    });

    const { result } = renderWithQuery(() => useConnectStatus());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current).toEqual({
      connectActive: true,
      connectManaged: true,
      connectState: "bound",
      deviceTokenSet: true,
      isLoading: false,
      isError: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a Luna that Connect managed before but revoked", async () => {
    stubStatus({
      has_admin: true,
      connect_active: false,
      connect_managed: true,
      connect_state: "revoked",
      device_token_set: true,
    });

    const { result } = renderWithQuery(() => useConnectStatus());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current).toMatchObject({
      connectActive: false,
      connectManaged: true,
      connectState: "revoked",
      deviceTokenSet: true,
    });
  });

  it("reports a never-linked Luna as unmanaged and unbound", async () => {
    stubStatus({
      has_admin: true,
      connect_active: false,
      connect_managed: false,
      connect_state: "unbound",
      device_token_set: false,
    });

    const { result } = renderWithQuery(() => useConnectStatus());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current).toMatchObject({
      connectActive: false,
      connectManaged: false,
      connectState: "unbound",
      deviceTokenSet: false,
    });
  });

  it("leaves connectState null when lunad does not send one", async () => {
    stubStatus({ has_admin: true, connect_active: false, connect_managed: false, device_token_set: false });

    const { result } = renderWithQuery(() => useConnectStatus());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.connectState).toBeNull();
  });

  it("leaves every field null while the status is loading", async () => {
    /** @type {(response: Response) => void} */
    let answerStatus = () => {};
    const pending = new Promise((resolve) => {
      answerStatus = resolve;
    });
    vi.stubGlobal("fetch", vi.fn(() => pending));

    const { result } = renderWithQuery(() => useConnectStatus());

    expect(result.current.isLoading).toBe(true);
    expect(result.current.connectActive).toBeNull();
    expect(result.current.connectManaged).toBeNull();
    expect(result.current.connectState).toBeNull();
    expect(result.current.deviceTokenSet).toBeNull();

    await act(async () => {
      answerStatus(jsonResponse({
        has_admin: true,
        connect_active: false,
        connect_managed: false,
        connect_state: "unbound",
      }));
    });
  });

  it("fails soft with nulls when the status read fails", async () => {
    stubStatus({ error: "boom" }, 500);

    const { result } = renderWithQuery(() => useConnectStatus());

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.connectActive).toBeNull();
    expect(result.current.connectManaged).toBeNull();
    expect(result.current.connectState).toBeNull();
    expect(result.current.deviceTokenSet).toBeNull();
  });
});

describe("useConnectActive and useDeviceTokenSet", () => {
  it("keep returning a plain boolean for the rest of the app", async () => {
    stubStatus({
      connect_active: false,
      connect_managed: true,
      connect_state: "unbound",
      device_token_set: true,
    });

    const { result } = renderWithQuery(() => ({
      active: useConnectActive(),
      token: useDeviceTokenSet(),
    }));

    await waitFor(() => expect(result.current.token).toBe(true));
    expect(result.current.active).toBe(false);
  });
});
