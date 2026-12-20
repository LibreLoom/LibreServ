// The email backup routes, one function each. Every route names the drive and
// the backup file's path; the first argument is always `file`, as
// `{ driveId, path }`. Nothing here builds HTML or reads state: the hooks in
// queries.js call these, and the views call those.
import { getJson, postJson, putJson } from "../../../lib/api.js";

const BASE = "/api/v1/mailbak";

/**
 * @typedef {{ driveId: string, path: string }} MailbakFile
 */

/**
 * The query string every route shares: the drive and the file's path, then
 * whatever the route adds. Unset values are left out so the server sees only
 * the filters that are on.
 * @param {MailbakFile} file
 * @param {Record<string, string | number | boolean | null | undefined>} [extra]
 * @returns {string}
 */
export function qs(file, extra = {}) {
  const params = new URLSearchParams({
    drive_id: file?.driveId || "",
    path: file?.path || "",
  });
  for (const [name, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null || value === "") continue;
    params.set(name, String(value));
  }
  return params.toString();
}

/**
 * A full route URL for links, downloads and images, where no fetch is involved.
 * @param {string} route
 * @param {MailbakFile} file
 * @param {Record<string, string | number | boolean | null | undefined>} [extra]
 * @returns {string}
 */
function url(route, file, extra) {
  return `${BASE}${route}?${qs(file, extra)}`;
}

/**
 * The backup's state, counts and last result.
 * @param {MailbakFile} file
 */
export function status(file) {
  return getJson(url("/status", file));
}

/**
 * What Luna can work out about an address: provider, server and sign-in method.
 * @param {MailbakFile} file
 * @param {string} address
 */
export function checkAddress(file, address) {
  return postJson(url("/setup/check-address", file), { address });
}

/**
 * The setup wizard's saved step and non-secret draft.
 * @param {MailbakFile} file
 */
export function getSetupProgress(file) {
  return getJson(url("/setup/progress", file));
}

/**
 * Save the setup wizard's step and draft. A typed password travels beside
 * the draft so Luna stores it in the credential store, never the file.
 * @param {MailbakFile} file
 * @param {{ current_step: string, step_data: Record<string, any>, password?: string }} body
 */
export function saveSetupProgress(file, body) {
  return putJson(url("/setup/progress", file), body || {});
}

/**
 * Try the server and sign-in without saving anything.
 * @param {MailbakFile} file
 * @param {Record<string, any>} draft
 */
export function setupTest(file, draft) {
  return postJson(url("/setup/test", file), draft || {});
}

/**
 * Begin the Microsoft device-code sign-in.
 * @param {MailbakFile} file
 */
export function microsoftStart(file) {
  return postJson(url("/setup/microsoft/start", file), {});
}

/**
 * Ask whether the Microsoft sign-in finished, was refused or expired.
 * @param {MailbakFile} file
 */
export function microsoftPoll(file) {
  return postJson(url("/setup/microsoft/poll", file), {});
}

/**
 * Save the credentials and settings, then start the first sync.
 * @param {MailbakFile} file
 * @param {Record<string, any>} draft
 */
export function setupFinish(file, draft) {
  return putJson(url("/setup/finish", file), draft || {});
}

/**
 * Replace the saved credential, for a new password or a finished Microsoft sign-in.
 * @param {MailbakFile} file
 * @param {{ password?: string }} [body]
 */
export function setCredentials(file, body) {
  return putJson(url("/setup/credentials", file), body || {});
}

/**
 * @param {MailbakFile} file
 */
export function getSettings(file) {
  return getJson(url("/settings", file));
}

/**
 * @param {MailbakFile} file
 * @param {Record<string, any>} body
 */
export function putSettings(file, body) {
  return putJson(url("/settings", file), body || {});
}

/**
 * Every folder on the account as last seen, selected or not.
 * @param {MailbakFile} file
 */
export function folders(file) {
  return getJson(url("/folders", file));
}

/**
 * Conversations (or single messages with `flat: 1`) in one folder.
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params]
 */
export function conversations(file, params) {
  return getJson(url("/conversations", file, params));
}

/**
 * One message with its body and attachments.
 * @param {MailbakFile} file
 * @param {number} id
 */
export function message(file, id) {
  return getJson(url("/message", file, { id }));
}

/**
 * The original `.eml` bytes, for a plain link.
 * @param {MailbakFile} file
 * @param {number} id
 */
export function rawUrl(file, id) {
  return url("/message/raw", file, { id });
}

/**
 * The attachment's bytes, for a plain link or image.
 * @param {MailbakFile} file
 * @param {number} id
 */
export function attachmentUrl(file, id) {
  return url("/attachment", file, { id });
}

/**
 * A small preview of an image attachment, for a tile.
 * @param {MailbakFile} file
 * @param {number} id
 */
export function thumbUrl(file, id) {
  return url("/attachment/thumb", file, { id });
}

/**
 * Copy an attachment into another drive.
 * @param {MailbakFile} file
 * @param {{ id: number, dest_drive_id: string, dest_dir: string }} body
 */
export function saveAttachment(file, body) {
  return postJson(url("/attachment/save", file), body || {});
}

/**
 * @param {MailbakFile} file
 * @param {{ q?: string, sort?: string }} [params]
 */
export function people(file, params) {
  return getJson(url("/people", file, params));
}

/**
 * One person with their years and the people they write with.
 * @param {MailbakFile} file
 * @param {string} key
 */
export function person(file, key) {
  return getJson(url("/people/detail", file, { key }));
}

/**
 * Join several addresses into one person.
 * @param {MailbakFile} file
 * @param {string[]} keys
 */
export function mergePeople(file, keys) {
  return postJson(url("/people/merge", file), { keys });
}

/**
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params]
 */
export function attachments(file, params) {
  return getJson(url("/attachments", file, params));
}

/**
 * Senders with a list header or an unsubscribe link.
 * @param {MailbakFile} file
 * @param {{ sort?: string }} [params]
 */
export function subscriptions(file, params) {
  return getJson(url("/subscriptions", file, params));
}

/**
 * Calendar events from `.ics` attachments between two Unix seconds.
 * @param {MailbakFile} file
 * @param {number} from
 * @param {number} to
 */
export function events(file, from, to) {
  return getJson(url("/events", file, { from, to }));
}

/**
 * What takes up space, grouped by sender, year, folder or one large message.
 * @param {MailbakFile} file
 * @param {string} [by]
 */
export function storage(file, by) {
  return getJson(url("/storage", file, { by }));
}

/**
 * Messages that left their backed-up folder.
 * @param {MailbakFile} file
 * @param {Record<string, any>} [params]
 */
export function left(file, params) {
  return getJson(url("/left", file, params));
}

/**
 * What is staged for deletion, in messages and bytes.
 * @param {MailbakFile} file
 */
export function deletes(file) {
  return getJson(url("/deletes", file));
}

/**
 * Stage messages, a sender's mail or everything in Moved or deleted.
 * @param {MailbakFile} file
 * @param {{ message_ids?: number[], sender?: string, left?: boolean }} body
 */
export function stageDeletes(file, body) {
  return postJson(url("/deletes", file), body || {});
}

/**
 * Take staged messages back out of the delete list.
 * @param {MailbakFile} file
 * @param {{ message_ids?: number[], sender?: string, left?: boolean }} body
 */
export function unstageDeletes(file, body) {
  return postJson(url("/deletes/remove", file), body || {});
}

/**
 * Delete everything staged, writing tombstones so sync never brings it back.
 * @param {MailbakFile} file
 */
export function commitDeletes(file) {
  return postJson(url("/deletes/commit", file), {});
}

/**
 * Free up the space deleted messages still take.
 * @param {MailbakFile} file
 */
export function compact(file) {
  return postJson(url("/compact", file), {});
}

/**
 * Start a sync now.
 * @param {MailbakFile} file
 */
export function syncNow(file) {
  return postJson(url("/sync", file), {});
}

/**
 * Forget the password and stop syncing; the backed-up mail stays.
 * @param {MailbakFile} file
 */
export function stopSyncing(file) {
  return postJson(url("/stop", file), {});
}
