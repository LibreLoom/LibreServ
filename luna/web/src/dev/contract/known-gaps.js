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
  {
    key: "GET /api/v1/connect/status",
    path: "$.connect_error",
    reason: "The generated fixture predates device auth; lunad now reports connection and pairing errors as connect_error. Remove this once a full ./ci run -p luna records the new response shape.",
  },
  {
    key: "GET /api/v1/search",
    path: "*",
    reason: "Mail hits now carry container, message_id and subject so a message result can open in its backup. The fixture is rewritten by a full ./ci run -p luna.",
  },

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
