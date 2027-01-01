/**
 * Lightweight viewer capability checks and conversion metadata.
 * Kept separate from officeConvert.js so callers that only check whether a
 * file can open (rows, search, navigation, recents) or render the conversion
 * hint do not pull officeStubs.js, archiveReader.js, or delimited.js into
 * the initial entry bundle.
 */

import { fileExtension, openableKind } from "./fileKinds.js";

/**
 * @typedef {{
 *   targetExt: string,
 *   targetLabel: "document" | "spreadsheet" | "presentation",
 *   convertible: boolean,
 * }} OfficeConversionHint
 */

/** @type {Record<string, OfficeConversionHint>} */
const HINT_BY_KIND = {
  csv: { targetExt: "xlsx", targetLabel: "spreadsheet", convertible: true },
  text: { targetExt: "docx", targetLabel: "document", convertible: true },
  markdown: { targetExt: "docx", targetLabel: "document", convertible: true },
  ebook: { targetExt: "docx", targetLabel: "document", convertible: true },
  notebook: { targetExt: "docx", targetLabel: "document", convertible: true },
  geo: { targetExt: "docx", targetLabel: "document", convertible: true },
  calendar: { targetExt: "docx", targetLabel: "document", convertible: true },
  contact: { targetExt: "docx", targetLabel: "document", convertible: true },
  // pdf->docx is a real conversion, but it needs a PDF text extractor we don't
  // ship. Hint only; the Download button covers the manual path.
  pdf: { targetExt: "docx", targetLabel: "document", convertible: false },
};

/**
 * Office-adjacent formats with no Luna preview at all, reachable only through
 * the viewer's cannot-open card (stale deep links, embeds). The hint names the
 * editable equivalent; none are convertible in the browser.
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
 * Metadata-only conversion lookup for a file, or null when no office-adjacent
 * format exists. `convertible: false` means the conversion is real but cannot
 * run in the browser (show the hint without the convert button).
 *
 * @param {string} name file basename
 * @param {string | null} kind openableKind() result
 * @returns {OfficeConversionHint | null}
 */
export function officeConversionHint(name, kind) {
  if (kind && HINT_BY_KIND[kind]) return HINT_BY_KIND[kind];
  if (!kind) {
    const target = HINT_BY_EXT[fileExtension(name)];
    if (target) {
      return { targetExt: target, targetLabel: TARGET_LABEL[target], convertible: false };
    }
  }
  return null;
}

/**
 * Can the file viewer open this name at all? True for real previews plus
 * office-adjacent formats that only get the conversion hint card, so clicking
 * a .doc explains the path forward instead of silently doing nothing.
 *
 * @param {string} name file basename
 * @returns {boolean}
 */
export function canViewerOpen(name) {
  return Boolean(openableKind(name)) || Boolean(officeConversionHint(name, null));
}
