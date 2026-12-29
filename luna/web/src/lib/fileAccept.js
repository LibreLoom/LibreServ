/**
 * File-format checks for file pickers. One accept string drives the browser's
 * file chooser and which Luna files a picker lets someone choose.
 */

/** Picture formats Forms stores and renders beside a form. */
export const PICTURE_ACCEPT = "image/jpeg,image/png,image/gif,image/webp,.jpg,.jpeg,.png,.gif,.webp";

/** Images the embedded drawing editors can place on a canvas or document. */
export const IMAGE_ACCEPT =
  "image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.png,.jpg,.jpeg,.gif,.webp,.svg";

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  xml: "application/xml",
  drawio: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  csv: "text/csv",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
};

/**
 * Best-effort MIME type from a file name. Used where a listing carries only a
 * name, or where a browser gave a File no type.
 *
 * @param {string} name
 * @returns {string}
 */
export function mimeForName(name) {
  const base = String(name || "").split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "";
  return MIME_BY_EXT[base.slice(dot + 1).toLowerCase()] || "";
}

/** @param {string} pattern @param {string} type */
function matchesType(pattern, type) {
  if (!type) return false;
  const mime = type.split(";")[0].trim().toLowerCase();
  if (pattern === "*/*") return true;
  if (pattern.endsWith("/*")) {
    return mime.startsWith(`${pattern.slice(0, -1).toLowerCase()}`);
  }
  return mime === pattern;
}

/**
 * Whether a file matches an HTML `accept` list (`image/png,.jpg,image/*`).
 * An empty list accepts every file.
 *
 * @param {string | undefined | null} accept
 * @param {{ name?: string, type?: string, mime?: string }} file
 * @returns {boolean}
 */
export function fileAcceptMatches(accept, file) {
  const patterns = String(accept || "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (patterns.length === 0) return true;

  const name = String(file?.name || "").split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const type = String(file?.type || file?.mime || "").split(";")[0].trim().toLowerCase()
    || mimeForName(name);

  return patterns.some((pattern) => {
    if (pattern.includes("/")) return matchesType(pattern, type);
    const wanted = pattern.replace(/^\*\./, "").replace(/^\./, "");
    return Boolean(ext) && ext === wanted;
  });
}
