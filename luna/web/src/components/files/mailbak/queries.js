// React Query wrappers for the email backup. A view asks for the thing it
// shows; these hooks name the cache entry, page the lists and refetch what a
// change touched. Every hook takes the backup `file` first.
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import * as api from "./api.js";

/**
 * @typedef {{ driveId: string, path: string }} MailbakFile
 */

/**
 * One staged-delete request: messages by id, a sender's mail, or everything
 * that left its folder.
 * @typedef {{ message_ids?: number[], sender?: string, left?: boolean, folder?: string, year?: number }} DeleteBody
 */

/** One page of conversations, the same size as the API default. */
const CONVERSATION_PAGE = 50;
/** Attachments are shown as tiles, so a page is a little larger. */
const ATTACHMENT_PAGE = 60;
/** Moved or deleted is a list like mail. */
const LEFT_PAGE = 50;
/** While a sync runs the pill and counts move, so ask often. */
const RUNNING_POLL_MS = 5_000;
/** Otherwise the backup changes on its schedule, which is minutes away. */
const IDLE_POLL_MS = 60_000;

/**
 * The cache key prefix shared by every query on one backup file.
 * @param {MailbakFile} file
 * @returns {string[]}
 */
export function mailbakKey(file) {
  return ["mailbak", file?.driveId || "", file?.path || ""];
}

/**
 * A key under one route, with the params that pick which rows it holds.
 * @param {MailbakFile} file
 * @param {string} route
 * @param {unknown} [params]
 */
function key(file, route, params) {
  return [...mailbakKey(file), route, params ?? null];
}

/**
 * Drop the paging fields from a view's filters: the hook sets `offset` and
 * `limit` itself, so a stray one from a view cannot fight it.
 * @param {Record<string, any>} [params]
 * @returns {Record<string, any>}
 */
function filtersOf(params) {
  const { offset: _offset, limit: _limit, ...rest } = params || {};
  return rest;
}

/**
 * The offset of the next page, or undefined when every row is loaded.
 * @param {{ total?: number, items?: unknown[] }} lastPage
 * @param {{ items?: unknown[] }[]} allPages
 */
function nextOffset(lastPage, allPages) {
  const loaded = allPages.reduce((count, page) => count + (page?.items?.length || 0), 0);
  const total = Number(lastPage?.total) || 0;
  if (!lastPage?.items?.length || loaded >= total) return undefined;
  return loaded;
}

/**
 * Forget every cached answer for one file, so the next render asks Luna again.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {MailbakFile} file
 */
export function invalidateAll(queryClient, file) {
  return queryClient.invalidateQueries({ queryKey: mailbakKey(file) });
}

/**
 * Invalidate the routes a change touched, plus the counts and the staged
 * delete list, which every change can move.
 * @param {import("@tanstack/react-query").QueryClient} queryClient
 * @param {MailbakFile} file
 * @param {string[]} routes
 */
function invalidateRoutes(queryClient, file, routes) {
  for (const route of [...routes, "status", "deletes"]) {
    queryClient.invalidateQueries({ queryKey: [...mailbakKey(file), route] });
  }
}

/** Views whose rows carry `pending_delete`, so staging moves them. */
const DELETE_ROUTES = [
  "conversations",
  "message",
  "people",
  "attachments",
  "subscriptions",
  "storage",
  "left",
];

/**
 * The backup's state, counts and last result. Polls faster while a sync runs.
 * @param {MailbakFile} file
 */
export function useStatus(file) {
  return useQuery({
    queryKey: key(file, "status"),
    queryFn: () => api.status(file),
    refetchInterval: (query) => (query.state.data?.running ? RUNNING_POLL_MS : IDLE_POLL_MS),
  });
}

/**
 * The cache key the setup wizard's saved progress lives under.
 * @param {MailbakFile} file
 */
export function setupProgressKey(file) {
  return key(file, "setup-progress");
}

/**
 * The setup wizard's saved step and draft. The editor asks while the backup
 * is still in setup and the person can write it; otherwise it stays idle.
 * @param {MailbakFile} file
 * @param {boolean} [enabled]
 */
export function useSetupProgress(file, enabled = true) {
  return useQuery({
    queryKey: setupProgressKey(file),
    queryFn: () => api.getSetupProgress(file),
    enabled,
  });
}

/**
 * Every folder on the account, selected or not.
 * @param {MailbakFile} file
 */
export function useFolders(file) {
  return useQuery({
    queryKey: key(file, "folders"),
    queryFn: () => api.folders(file),
  });
}

/**
 * @param {MailbakFile} file
 */
export function useSettings(file) {
  return useQuery({
    queryKey: key(file, "settings"),
    queryFn: () => api.getSettings(file),
  });
}

/**
 * Conversations in a folder, 50 at a time; `flat` gives one row per message.
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params] folder, q, from, year, flat
 */
export function useConversations(file, params) {
  const filters = filtersOf(params);
  return useInfiniteQuery({
    queryKey: key(file, "conversations", filters),
    queryFn: ({ pageParam }) =>
      api.conversations(file, { ...filters, offset: pageParam, limit: CONVERSATION_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => nextOffset(lastPage, allPages),
    // A new folder, search or list mode keeps the rows on screen while its
    // answer arrives, so the page slides in with content instead of a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * One message, once an id is picked.
 * @param {MailbakFile} file
 * @param {number | null} [id]
 */
export function useMessage(file, id) {
  return useQuery({
    queryKey: key(file, "message", id ?? null),
    queryFn: () => api.message(file, id),
    enabled: id != null,
  });
}

/**
 * @param {MailbakFile} file
 * @param {{ q?: string, sort?: string }} [params]
 */
export function usePeople(file, params) {
  return useQuery({
    queryKey: key(file, "people", params ?? null),
    queryFn: () => api.people(file, params),
    // A new sort keeps the rows on screen while its answer arrives, so the
    // list reorders in place instead of the view vanishing for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * One person with their years and close contacts, once a key is picked.
 * @param {MailbakFile} file
 * @param {string | null} [personKey]
 */
export function usePerson(file, personKey) {
  return useQuery({
    queryKey: key(file, "person", personKey ?? null),
    queryFn: () => api.person(file, personKey),
    enabled: Boolean(personKey),
  });
}

/**
 * Attachments as tiles, 60 at a time.
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params] kind, from, year, sort
 */
export function useAttachments(file, params) {
  const filters = filtersOf(params);
  return useInfiniteQuery({
    queryKey: key(file, "attachments", filters),
    queryFn: ({ pageParam }) =>
      api.attachments(file, { ...filters, offset: pageParam, limit: ATTACHMENT_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => nextOffset(lastPage, allPages),
    // A new type, sender, year or order keeps the tiles on screen while its
    // answer arrives, so the grid swaps once instead of vanishing for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * @param {MailbakFile} file
 * @param {{ sort?: string }} [params]
 */
export function useSubscriptions(file, params) {
  return useQuery({
    queryKey: key(file, "subscriptions", params ?? null),
    queryFn: () => api.subscriptions(file, params),
    // A new sort keeps the rows on screen while its answer arrives, so the
    // table reorders in place instead of vanishing for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * Calendar events between two Unix seconds.
 * @param {MailbakFile} file
 * @param {number} from
 * @param {number} to
 */
export function useEvents(file, from, to) {
  return useQuery({
    queryKey: key(file, "events", { from, to }),
    queryFn: () => api.events(file, from, to),
    // Stepping to another month keeps the calendar on screen while its events
    // arrive, so the grid does not vanish for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * @param {MailbakFile} file
 * @param {string} by sender, year, folder or largest
 */
export function useStorage(file, by) {
  return useQuery({
    queryKey: key(file, "storage", by ?? null),
    queryFn: () => api.storage(file, by),
    // A new grouping keeps the rows on screen while its answer arrives, so the
    // list swaps once instead of vanishing for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * Messages that left their folder, 50 at a time.
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params] folder, year
 */
export function useLeft(file, params) {
  const filters = filtersOf(params);
  return useInfiniteQuery({
    queryKey: key(file, "left", filters),
    queryFn: ({ pageParam }) =>
      api.left(file, { ...filters, offset: pageParam, limit: LEFT_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => nextOffset(lastPage, allPages),
    // A new folder or year keeps the rows on screen while its answer arrives,
    // so the list swaps once instead of vanishing for a spinner.
    placeholderData: keepPreviousData,
  });
}

/**
 * What is staged for deletion. MailbakEditor turns its count into the frame's
 * saved-or-not state.
 * @param {MailbakFile} file
 */
export function useDeletes(file) {
  return useQuery({
    queryKey: key(file, "deletes"),
    queryFn: () => api.deletes(file),
  });
}

/**
 * @param {MailbakFile} file
 */
export function useStageDeletes(file) {
  const queryClient = useQueryClient();
  /** @param {DeleteBody} body */
  const stage = (body) => api.stageDeletes(file, body);
  return useMutation({
    mutationFn: stage,
    onSuccess: () => invalidateRoutes(queryClient, file, DELETE_ROUTES),
  });
}

/**
 * @param {MailbakFile} file
 */
export function useUnstageDeletes(file) {
  const queryClient = useQueryClient();
  /** @param {DeleteBody} body */
  const unstage = (body) => api.unstageDeletes(file, body);
  return useMutation({
    mutationFn: unstage,
    onSuccess: () => invalidateRoutes(queryClient, file, DELETE_ROUTES),
  });
}

/**
 * Start a sync now. Everything in the file can move, so every query refetches.
 * @param {MailbakFile} file
 */
export function useSyncNow(file) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.syncNow(file),
    onSuccess: () => invalidateAll(queryClient, file),
  });
}

/**
 * Free up the space deleted messages still take.
 * @param {MailbakFile} file
 */
export function useCompact(file) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.compact(file),
    onSuccess: () => invalidateRoutes(queryClient, file, ["storage"]),
  });
}
