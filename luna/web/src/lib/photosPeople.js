import { deleteJson, getJson, postJson, putJson } from "./api.js";

/** Query key prefixes shared by the People UI and its invalidations. */
export const PEOPLE_QUERY_KEY = ["photos-people"];
export const PEOPLE_SETTINGS_QUERY_KEY = ["photos-people-settings"];
export const FILTER_FACETS_QUERY_KEY = ["photos-filter-facets"];
export const FACES_QUERY_KEY = ["photos-faces"];

/**
 * @typedef {import("../components/photos/FaceCrop.jsx").FaceCover} FaceCover
 * @typedef {import("../components/photos/PeopleRow.jsx").PersonEntry} PersonEntry
 */

/** @param {string} id */
function personPath(id, suffix = "") {
  return `/api/v1/photos/people/${encodeURIComponent(id)}${suffix}`;
}

/** @param {{ all?: boolean, hidden?: boolean }} [opts] */
export function peopleListUrl({ all = true, hidden = true } = {}) {
  const params = new URLSearchParams();
  params.set("all", all ? "1" : "0");
  params.set("hidden", hidden ? "1" : "0");
  return `/api/v1/photos/people?${params}`;
}

/** @param {{ all?: boolean, hidden?: boolean }} [opts] */
export function photosPeopleQuery(opts = {}) {
  return {
    queryKey: PEOPLE_QUERY_KEY,
    queryFn: (/** @type {{ signal?: AbortSignal }} */ { signal }) =>
      getJson(peopleListUrl(opts), signal ? { signal } : undefined),
    retry: false,
  };
}

export function photosPeopleSettingsQuery() {
  return {
    queryKey: PEOPLE_SETTINGS_QUERY_KEY,
    queryFn: (/** @type {{ signal?: AbortSignal }} */ { signal }) =>
      getJson("/api/v1/photos/people/settings", signal ? { signal } : undefined),
    retry: false,
  };
}

/** @param {string} driveId @param {string} path */
export function photosFacesUrl(driveId, path) {
  return `/api/v1/photos/faces?drive_id=${encodeURIComponent(driveId)}&path=${encodeURIComponent(path)}`;
}

/** @param {string} driveId @param {string} path */
export function photosFacesQuery(driveId, path) {
  return {
    queryKey: ["photos-faces", driveId, path],
    queryFn: (/** @type {{ signal?: AbortSignal }} */ { signal }) =>
      getJson(photosFacesUrl(driveId, path), signal ? { signal } : undefined),
    retry: false,
  };
}

export const peopleApi = {
  /** @param {string} id @param {string} name */
  rename: (id, name) => putJson(personPath(id, "/name"), { name }),
  /** @param {string} sourceId @param {string} targetId */
  merge: (sourceId, targetId) =>
    postJson("/api/v1/photos/people/merge", { source_id: sourceId, target_id: targetId }),
  /** @param {string} id @param {Record<string, any>} [options] */
  suggestions: (id, options) => getJson(personPath(id, "/suggestions"), options),
  /** @param {string} id @param {Record<string, any>} [options] */
  faces: (id, options) => getJson(personPath(id, "/faces"), options),
  /** @param {string} id @param {string[]} faces */
  split: (id, faces) => postJson(personPath(id, "/split"), { faces }),
  /** @param {string} faceId @param {string} personId */
  notPerson: (faceId, personId) =>
    postJson(`/api/v1/photos/faces/${encodeURIComponent(faceId)}/not-person`, {
      person_id: personId,
    }),
  /** @param {string} id @param {boolean} hidden */
  setHidden: (id, hidden) => putJson(personPath(id, "/hidden"), { hidden }),
  /** @param {boolean} enabled */
  setSettings: (enabled) => putJson("/api/v1/photos/people/settings", { enabled }),
  deleteAll: () => deleteJson("/api/v1/photos/people"),
};

const EMPTY_PEOPLE = Object.freeze([]);

/**
 * Normalize the `/photos/people` response. Missing, malformed, disabled or
 * low-memory responses all become an unavailable empty list so the UI hides
 * itself quietly.
 *
 * @param {any} data
 */
export function normalizePeopleData(data) {
  const valid = Boolean(data && typeof data === "object" && !Array.isArray(data));
  const enabled = valid && data.enabled === true;
  return {
    enabled,
    memoryOk: valid && data.memory_ok !== false,
    scanning: valid && Boolean(data.scanning),
    left: valid && typeof data.left === "number" ? data.left : null,
    people: valid && Array.isArray(data.people) ? data.people : EMPTY_PEOPLE,
    hiddenPeople: valid && Array.isArray(data.hidden_people) ? data.hidden_people : EMPTY_PEOPLE,
  };
}

/**
 * Find a person/group entry in a raw `/photos/people` response.
 * @param {any} data
 * @param {string} id
 * @returns {PersonEntry|null}
 */
export function findPersonEntry(data, id) {
  if (!id) return null;
  const normalized = normalizePeopleData(data);
  if (!normalized.enabled && normalized.people.length === 0 && normalized.hiddenPeople.length === 0) {
    return null;
  }
  return (
    normalized.people.find((entry) => entry?.id === id) ||
    normalized.hiddenPeople.find((entry) => entry?.id === id) ||
    null
  );
}

/**
 * Invalidate every People-related query: lists, facets, faces, settings,
 * photo listings and the status chip.
 * @param {import("@tanstack/react-query").QueryClient|null|undefined} queryClient
 */
export function invalidatePeopleQueries(queryClient) {
  if (!queryClient) return;
  for (const queryKey of [
    PEOPLE_QUERY_KEY,
    PEOPLE_SETTINGS_QUERY_KEY,
    FILTER_FACETS_QUERY_KEY,
    FACES_QUERY_KEY,
    ["photos-person-faces"],
    ["photos-people-suggestions"],
    ["photos"],
    ["photos-status"],
  ]) {
    queryClient.invalidateQueries({ queryKey });
  }
}
