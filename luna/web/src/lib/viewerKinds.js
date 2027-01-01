import { fileExtension, openableKind } from "./fileKinds.js";

/**
 * Office-adjacent formats with no Luna preview at all, reachable only
 * through the viewer's cannot-open card (stale deep links, embeds). The hint
 * names the editable equivalent; none are convertible in the browser.
 * @type {Record<string, "docx" | "xlsx" | "pptx">}
 */
export const HINT_BY_EXT = {
  doc: "docx", dot: "docx", pages: "docx", wps: "docx", hwp: "docx",
  hwpx: "docx", fb2: "docx", mht: "docx", mhtml: "docx", sxw: "docx",
  stw: "docx",
  numbers: "xlsx", et: "xlsx", ett: "xlsx", sxc: "xlsx",
  key: "pptx", dps: "pptx", dpt: "pptx", pot: "pptx", sxi: "pptx",
};

/** @type {Record<"docx" | "xlsx" | "pptx", "document" | "spreadsheet" | "presentation">} */
export const TARGET_LABEL = {
  docx: "document",
  xlsx: "spreadsheet",
  pptx: "presentation",
};

/**
 * Can the file viewer open this name at all? True for real previews plus
 * office-adjacent formats that only get the conversion hint card, so clicking
 * a .doc explains the path forward instead of silently doing nothing.
 *
 * @param {string} name file basename
 * @returns {boolean}
 */
export function canViewerOpen(name) {
  return Boolean(openableKind(name)) || Boolean(HINT_BY_EXT[fileExtension(name)]);
}
