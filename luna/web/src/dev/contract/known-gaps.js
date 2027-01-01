/** Known, intentional or not-yet-fixed differences. key = normalized ("GET /api/v1/drives/{}/backups/{}/versions"),
 *  path = JSON path from the failure message ("$[].current") or "*" for the whole route. Remove an entry when fixed. */

// The email backup routes are new; only a full ./ci run -p luna records their shapes.
// GET /api/v1/mailbak/message/raw, /attachment and /attachment/thumb are skipped in
// cases.js because they answer file bytes, so they need no gap here.
const MAILBAK_ROUTES = [
  "GET /api/v1/mailbak/status",
  "GET /api/v1/mailbak/setup/progress",
  "PUT /api/v1/mailbak/setup/progress",
  "POST /api/v1/mailbak/setup/check-address",
  "POST /api/v1/mailbak/setup/test",
  "POST /api/v1/mailbak/setup/microsoft/start",
  "POST /api/v1/mailbak/setup/microsoft/poll",
  "PUT /api/v1/mailbak/setup/finish",
  "PUT /api/v1/mailbak/setup/credentials",
  "GET /api/v1/mailbak/settings",
  "PUT /api/v1/mailbak/settings",
  "GET /api/v1/mailbak/folders",
  "POST /api/v1/mailbak/sync",
  "POST /api/v1/mailbak/stop",
  "GET /api/v1/mailbak/conversations",
  "GET /api/v1/mailbak/message",
  "POST /api/v1/mailbak/attachment/save",
  "GET /api/v1/mailbak/people",
  "GET /api/v1/mailbak/people/detail",
  "POST /api/v1/mailbak/people/merge",
  "GET /api/v1/mailbak/attachments",
  "GET /api/v1/mailbak/subscriptions",
  "GET /api/v1/mailbak/events",
  "GET /api/v1/mailbak/storage",
  "GET /api/v1/mailbak/left",
  "GET /api/v1/mailbak/deletes",
  "POST /api/v1/mailbak/deletes",
  "POST /api/v1/mailbak/deletes/remove",
  "POST /api/v1/mailbak/deletes/commit",
  "POST /api/v1/mailbak/compact",
];

/** @type {{ key: string, path: string, reason: string }[]} */
export const KNOWN_GAPS = [
  // Combined startup bootstrap endpoint is new; a full ./ci run -p luna records its shape.
  { key: "GET /api/v1/auth/bootstrap", path: "*", reason: "New combined startup bootstrap route; recorded by the next full luna run." },
  // People in Photos endpoints are new; a full ./ci run -p luna records their shapes.
  { key: "GET /api/v1/photos/people", path: "*", reason: "New People in Photos route; recorded by the next full luna run." },
  { key: "GET /api/v1/photos/people/settings", path: "*", reason: "New People in Photos route; recorded by the next full luna run." },
  { key: "GET /api/v1/photos/faces", path: "*", reason: "New People in Photos route; recorded by the next full luna run." },
  { key: "GET /api/v1/photos/status", path: "$.people_reading", reason: "New People in Photos scanning flag; recorded by the next full luna run." },
  { key: "GET /api/v1/photos/status", path: "$.people_left", reason: "New People in Photos scanning count; recorded by the next full luna run." },
  { key: "GET /api/v1/setup/preflight", path: "$.checks.people_photos", reason: "New People in Photos system check row; recorded by the next full luna run." },
  { key: "GET /api/v1/system/health/check", path: "$.checks.people_photos", reason: "New People in Photos system check row; recorded by the next full luna run." },
  // Devices moved from access tokens to bearer-token codes with rotation,
  // reconnect state, and coarse activity. The fixture is rewritten by a full
  // ./ci run -p luna.
  { key: "GET /api/v1/device-tokens", path: "$[].expires_at", reason: "Access tokens became devices; expires_at is gone." },
  { key: "GET /api/v1/device-tokens", path: "$[].revoked", reason: "Access tokens became devices; revoked rows surface through needs_reconnect." },
  { key: "GET /api/v1/device-tokens", path: "$[].files", reason: "Devices report their files scope." },
  { key: "GET /api/v1/device-tokens", path: "$[].manage_other_apps", reason: "Devices report their manage-other-apps scope." },
  { key: "GET /api/v1/device-tokens", path: "$[].connecting", reason: "Devices report a pending enrollment." },
  { key: "GET /api/v1/device-tokens", path: "$[].needs_reconnect", reason: "Devices report a broken chain that needs sign-in." },
  { key: "GET /api/v1/device-tokens", path: "$[].rotatable", reason: "Static advanced tokens report that they cannot rotate." },
  { key: "GET /api/v1/device-tokens", path: "$[].last_location", reason: "Devices report the last coarse location." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].action", reason: "Usage is coarse activity now, without action." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].detail", reason: "Usage is coarse activity now, without detail." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].client", reason: "Usage is coarse activity now, without client." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].origin", reason: "Usage is coarse activity now, without origin." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].category", reason: "Coarse activity reports a category." },
  { key: "GET /api/v1/device-tokens/{}/usage", path: "$[].location", reason: "Coarse activity reports a location." },
  {
    key: "GET /api/v1/connect/status",
    path: "$.connect_error",
    reason: "The generated fixture predates device auth; lunad now reports connection and pairing errors as connect_error. Remove this once a full ./ci run -p luna records the new response shape.",
  },
  {
    key: "GET /api/v1/search",
    path: "*",
    reason: "Mail hits now carry container, message_id, subject and match_detail so a message result can open in its backup and say how it matched. The fixture is rewritten by a full ./ci run -p luna.",
  },
  {
    key: "GET /api/v1/photos/status",
    path: "*",
    reason: "Status reports a structured issue instead of last_error so the indexing status chip can offer Rescan. The fixture is rewritten by a full ./ci run -p luna.",
  },

  // Physical LUKS model: closed containers are detected devices, registered rows
  // have no `locked`, and unlock is by physical device name. The fixture is
  // rewritten by a full ./ci run -p luna.
  { key: "GET /api/v1/drives", path: "$[].locked", reason: "Registered drive rows have no locked field; a closed encrypted drive is state missing." },
  { key: "GET /api/v1/drives/{}/encryption", path: "$.locked", reason: "Encryption state has no locked field; closed containers report status disconnected." },
  { key: "POST /api/v1/drives/{}/unlock", path: "$.drive_id", reason: "Physical unlock returns drive_id; the fixture recorded the old id-keyed unlock." },
  { key: "POST /api/v1/drives/{}/unlock", path: "$.label", reason: "Physical unlock returns the label; the fixture recorded the old id-keyed unlock." },
  { key: "POST /api/v1/drives/{}/unlock", path: "$.added", reason: "Physical unlock returns added; the fixture recorded the old id-keyed unlock." },

  // Forms can store these, but the recorded lunad test documents are plain:
  // the web editor's own fields (v, afterSection, routes) and a payment's
  // amount ride along only when a form actually uses them.
  {
    key: "GET /s/{}",
    path: "$.form.questions[].config.routes",
    reason: "A choice question stores branch routes; the recorded form had none.",
  },
  {
    key: "GET /s/{}",
    path: "$.form.questions[].config.amount",
    reason: "A payment question stores its fixed amount; the recorded form used amountMode.",
  },
  {
    key: "GET /s/{}",
    path: "$.form.questions[].v",
    reason: "The web form model writes a schema version per question; the recorded form had none.",
  },
  {
    key: "GET /s/{}",
    path: "$.form.questions[].afterSection",
    reason: "A section stores where it branches to; the recorded form had none.",
  },
  ...MAILBAK_ROUTES.map((key) => ({
    key,
    path: "*",
    reason: "New route; the contract fixture is rewritten by a full luna run.",
  })),
];
