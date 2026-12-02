import { createElement } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateAll,
  mailbakKey,
  useConversations,
  useStageDeletes,
  useStatus,
} from "./queries.js";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  conversations: vi.fn(),
  stageDeletes: vi.fn(),
}));

vi.mock("./api.js", () => ({
  status: mocks.status,
  conversations: mocks.conversations,
  stageDeletes: mocks.stageDeletes,
}));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function wrapperFor(client) {
  return ({ children }) => createElement(QueryClientProvider, { client }, children);
}

function pageOf(count, start) {
  return Array.from({ length: count }, (_, index) => ({ id: start + index }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("useStatus", () => {
  it("loads the status for this file", async () => {
    const answer = { state: "ready", running: false, counts: { messages: 48212 } };
    mocks.status.mockResolvedValue(answer);
    const client = newClient();

    const { result } = renderHook(() => useStatus(file), { wrapper: wrapperFor(client) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.status).toHaveBeenCalledWith(file);
    expect(client.getQueryData([...mailbakKey(file), "status", null])).toEqual(answer);
  });
});

describe("useConversations", () => {
  it("asks 50 at a time and stops after the last page", async () => {
    mocks.conversations
      .mockResolvedValueOnce({ total: 120, items: pageOf(50, 0) })
      .mockResolvedValueOnce({ total: 120, items: pageOf(50, 50) })
      .mockResolvedValueOnce({ total: 120, items: pageOf(20, 100) });
    const client = newClient();
    const { result } = renderHook(() => useConversations(file, { folder: "Inbox" }), {
      wrapper: wrapperFor(client),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // React Query only re-renders for the fields a test has read, so read
    // hasNextPage now to be told when the last page flips it.
    expect(result.current.hasNextPage).toBe(true);
    expect(mocks.conversations).toHaveBeenNthCalledWith(1, file, {
      folder: "Inbox",
      offset: 0,
      limit: 50,
    });

    await act(async () => {
      await result.current.fetchNextPage();
    });
    expect(mocks.conversations).toHaveBeenNthCalledWith(2, file, {
      folder: "Inbox",
      offset: 50,
      limit: 50,
    });

    await act(async () => {
      await result.current.fetchNextPage();
    });
    expect(mocks.conversations).toHaveBeenNthCalledWith(3, file, {
      folder: "Inbox",
      offset: 100,
      limit: 50,
    });
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
  });
});

describe("useStageDeletes", () => {
  it("stages the messages and refreshes the lists and counts", async () => {
    mocks.stageDeletes.mockResolvedValue({ added: 2, count: 2, bytes: 8192 });
    const client = newClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useStageDeletes(file), { wrapper: wrapperFor(client) });

    await act(async () => {
      await result.current.mutateAsync({ message_ids: [981, 982] });
    });

    expect(mocks.stageDeletes).toHaveBeenCalledWith(file, { message_ids: [981, 982] });
    const keys = invalidate.mock.calls.map(([filters]) => filters.queryKey);
    expect(keys).toContainEqual([...mailbakKey(file), "conversations"]);
    expect(keys).toContainEqual([...mailbakKey(file), "status"]);
    expect(keys).toContainEqual([...mailbakKey(file), "deletes"]);
  });
});

describe("invalidateAll", () => {
  it("marks every query for one file as stale", async () => {
    const client = newClient();
    const statusKey = [...mailbakKey(file), "status", null];
    client.setQueryData(statusKey, { state: "ready" });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    await invalidateAll(client, file);

    expect(invalidate).toHaveBeenCalledWith({ queryKey: mailbakKey(file) });
    expect(client.getQueryState(statusKey)?.isInvalidated).toBe(true);
  });
});
