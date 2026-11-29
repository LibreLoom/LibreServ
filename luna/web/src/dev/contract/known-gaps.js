/** Known, intentional or not-yet-fixed differences. key = normalized ("GET /api/v1/drives/{}/backups/{}/versions"),
 *  path = JSON path from the failure message ("$[].current") or "*" for the whole route. Remove an entry when fixed. */
/** @type {{ key: string, path: string, reason: string }[]} */
export const KNOWN_GAPS = [
  {
    key: "GET /api/v1/connect/status",
    path: "$.connect_error",
    reason: "The generated fixture predates device auth; lunad now reports connection and pairing errors as connect_error. Remove this once a full ./ci run -p luna records the new response shape.",
  },
];
