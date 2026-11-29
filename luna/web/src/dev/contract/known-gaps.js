/** Known, intentional or not-yet-fixed differences. key = normalized ("GET /api/v1/drives/{}/backups/{}/versions"),
 *  path = JSON path from the failure message ("$[].current") or "*" for the whole route. Remove an entry when fixed. */
/** @type {{ key: string, path: string, reason: string }[]} */
export const KNOWN_GAPS = [
  {
    key: "GET /api/v1/setup/preflight",
    path: "$.checks.video_tools.more",
    reason: "lunad adds `more` (and details.missing) to video_tools only when a video tool is missing. The recorded run had ffmpeg and ffprobe, so lunad's row passed without either, and the fixture holds no warning sample. The setup warning scenario shows the real warning text.",
  },
  {
    key: "GET /api/v1/connect/status",
    path: "$.connect_error",
    reason: "The generated fixture predates device auth; lunad now reports connection and pairing errors as connect_error. Remove this once a full ./ci run -p luna records the new response shape.",
  },
];
