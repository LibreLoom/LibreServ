/**
 * Client-side printing, PDF output and page-image exports for EuroOffice.
 *
 * The stock editor sends `asc_Print` / PDF `asc_DownloadAs` to a Document
 * Server `/downloadas` endpoint that turns the live document into a PDF. Luna
 * has no Document Server, so those requests fail. Instead, render the editor's
 * own pages to print-resolution raster images with the same page renderers the
 * editor's print preview uses, then hand the browser a print document, build a
 * small image-backed PDF locally, or zip the page images for JPG/PNG export.
 */

import { buildStoreZip } from "../../../lib/officeStubs.js";

const RENDER_LONG_SIDE = 1800;
/** Asc.c_oAscFileType.PDF / PDFA. */
const PDF_FILE_TYPES = new Set([513, 521]);
/** Asc.c_oAscFileType.JPG / PNG -> file extension in the exported zip. */
/** @type {Map<number, "jpg" | "png">} */
const IMAGE_FILE_TYPES = new Map([
  [1025, "jpg"],
  [1029, "png"],
]);

/**
 * @param {unknown} fileType
 * @returns {boolean}
 */
export function isEuroOfficePdfFileType(fileType) {
  return PDF_FILE_TYPES.has(Number(fileType) || 0);
}

/**
 * @param {unknown} fileType
 * @returns {"jpg" | "png" | null}
 */
export function euroOfficeImageFormat(fileType) {
  return IMAGE_FILE_TYPES.get(Number(fileType) || 0) ?? null;
}

/**
 * Parse the editor's print page range (`"all"`, `"2"`, `"1-3,5"`) into
 * zero-based page indexes within `pageCount`.
 * @param {unknown} spec
 * @param {number} pageCount
 * @returns {number[]}
 */
export function parsePrintPageRange(spec, pageCount) {
  const count = Math.max(0, Math.floor(Number(pageCount) || 0));
  if (count === 0) return [];
  const all = Array.from({ length: count }, (_, i) => i);
  if (spec == null) return all;
  const text = String(spec).trim().toLowerCase();
  if (!text || text === "all") return all;
  const picked = new Set();
  for (const raw of text.split(",")) {
    const part = raw.trim();
    if (!part) continue;
    const match = part.match(/^(\d+)(?:\s*-\s*(\d*))?$/);
    if (!match) continue;
    let start = Number(match[1]);
    let end = start;
    if (match[2] === "") end = count; // "2-" runs through the last page
    else if (match[2] != null) end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    // Page numbers are one-based; treat 0 like another spelling of the first
    // page (the editor's own range validator does the same).
    start = Math.max(1, start);
    end = Math.max(1, end);
    if (end < start) [start, end] = [end, start];
    for (let page = start; page <= end; page++) {
      if (page >= 1 && page <= count) picked.add(page - 1);
    }
  }
  return picked.size ? [...picked].sort((a, b) => a - b) : all;
}

/**
 * @param {string} value
 */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Printable HTML: one page-sized block per rendered document page. Named
 * `@page` rules carry each page's own dimensions, so mixed portrait/landscape
 * pages (spreadsheets, slide decks) print at their real paper size/orientation
 * with no margins instead of being squeezed onto the printer default.
 * @param {Array<{ dataUrl: string, widthMm?: number, heightMm?: number }>} pages
 * @param {string} [title]
 */
export function buildPrintHtml(pages, title = "") {
  const dims = pages.map((page) => ({
    widthMm: Number(page.widthMm) > 0 ? Number(page.widthMm) : 210,
    heightMm: Number(page.heightMm) > 0 ? Number(page.heightMm) : 297,
  }));
  const blocks = pages
    .map((page, index) => {
      const { widthMm, heightMm } = dims[index];
      return (
        `<div class="page page-${index}" ` +
        `style="page:luna-page-${index};width:${formatNumber(widthMm)}mm;` +
        `height:${formatNumber(heightMm)}mm">` +
        `<img src="${escapeHtml(page.dataUrl)}" alt=""></div>`
      );
    })
    .join("");
  const pageRules = dims
    .map(
      ({ widthMm, heightMm }, index) =>
        `@page luna-page-${index}{size:${formatNumber(widthMm)}mm ${formatNumber(heightMm)}mm;margin:0}`,
    )
    .join("");
  return (
    "<!doctype html><html><head><meta charset=\"utf-8\">" +
    `<title>${escapeHtml(title || "Document")}</title>` +
    "<style>" +
    "@page{margin:0}" +
    pageRules +
    "*{box-sizing:border-box}" +
    "html,body{margin:0;padding:0;background:#fff}" + // color-scan: ignore-line -- printed page paper background
    ".page{display:flex;align-items:center;justify-content:center;" +
    "overflow:hidden;break-inside:avoid;page-break-inside:avoid;" +
    "break-after:page;page-break-after:always}" +
    ".page:last-child{break-after:auto;page-break-after:auto}" +
    ".page img{display:block;width:100%;height:100%;object-fit:contain;" +
    "-webkit-print-color-adjust:exact;print-color-adjust:exact}" +
    "</style></head><body>" +
    blocks +
    "</body></html>"
  );
}

/**
 * @param {string} dataUrl
 * @returns {Uint8Array}
 */
function decodeDataUrl(dataUrl) {
  const text = String(dataUrl || "");
  const comma = text.indexOf(",");
  if (!text.startsWith("data:") || comma < 0) {
    return new TextEncoder().encode(text);
  }
  const meta = text.slice(0, comma);
  const payload = text.slice(comma + 1);
  if (/;base64(?:;|$)/i.test(meta)) {
    const binary = atob(payload);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(decodeURIComponent(payload));
}

/** @param {number} mm */
function mmToPt(mm) {
  return (mm * 72) / 25.4;
}

/** @param {number} value */
function formatNumber(value) {
  return Number.isFinite(value) ? value.toFixed(3) : "0";
}

/** @param {string} value */
function pdfHexString(value) {
  let hex = "feff";
  const text = String(value ?? "");
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).padStart(4, "0");
  }
  return `<${hex.toUpperCase()}>`;
}

/**
 * Minimal PDF 1.4 writer: one full-page JPEG image per page. The editor's
 * rendered canvases are already JPEG data URLs, so they embed directly as
 * `/DCTDecode` image XObjects without re-encoding.
 * @param {Array<{ dataUrl: string, widthMm: number, heightMm: number, pixelWidth?: number, pixelHeight?: number }>} pages
 * @param {string} [title]
 * @returns {Uint8Array}
 */
export function buildPrintPdf(pages, title = "") {
  if (!pages?.length) throw new Error("No pages to print.");
  const encoder = new TextEncoder();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let offset = 0;
  /** @param {string | Uint8Array} part */
  const put = (part) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part;
    chunks.push(bytes);
    offset += bytes.length;
  };
  /** @type {number[]} */
  const offsets = [];
  /** @param {number} id */
  const beginObject = (id) => {
    offsets[id] = offset;
    put(`${id} 0 obj\n`);
  };
  const endObject = () => put("\nendobj\n");

  put(
    new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3,
      0xcf, 0xd3, 0x0a,
    ]),
  );

  const pageCount = pages.length;
  const infoId = 3 + pageCount * 3;
  const pageIds = pages.map((_, i) => 3 + i * 3);

  beginObject(1);
  put("<< /Type /Catalog /Pages 2 0 R >>");
  endObject();

  beginObject(2);
  put(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`,
  );
  endObject();

  pages.forEach((page, index) => {
    const pageId = pageIds[index];
    const contentId = pageId + 1;
    const imageId = pageId + 2;
    const widthMm = Number(page.widthMm) > 0 ? Number(page.widthMm) : 210;
    const heightMm = Number(page.heightMm) > 0 ? Number(page.heightMm) : 297;
    const widthPt = mmToPt(widthMm);
    const heightPt = mmToPt(heightMm);
    const image = decodeDataUrl(page.dataUrl);
    const pixelWidth = Math.max(
      1,
      Math.round(
        Number(page.pixelWidth) || (widthMm / 25.4) * 150,
      ),
    );
    const pixelHeight = Math.max(
      1,
      Math.round(
        Number(page.pixelHeight) || (heightMm / 25.4) * 150,
      ),
    );

    beginObject(pageId);
    put(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${formatNumber(widthPt)} ${formatNumber(heightPt)}] ` +
        `/Resources << /XObject << /Im0 ${imageId} 0 R >> /ProcSet [/PDF /ImageC] >> ` +
        `/Contents ${contentId} 0 R >>`,
    );
    endObject();

    const content = encoder.encode(
      `q\n${formatNumber(widthPt)} 0 0 ${formatNumber(heightPt)} 0 0 cm\n/Im0 Do\nQ\n`,
    );
    beginObject(contentId);
    put(`<< /Length ${content.length} >>\nstream\n`);
    put(content);
    put("endstream");
    endObject();

    beginObject(imageId);
    put(
      `<< /Type /XObject /Subtype /Image /Width ${pixelWidth} /Height ${pixelHeight} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.length} >>\nstream\n`,
    );
    put(image);
    put("\nendstream");
    endObject();
  });

  beginObject(infoId);
  put(`<< /Title ${pdfHexString(title || "Document")} /Producer (Luna) >>`);
  endObject();

  const xrefOffset = offset;
  put(`xref\n0 ${infoId + 1}\n`);
  put("0000000000 65535 f \n");
  for (let id = 1; id <= infoId; id++) {
    put(`${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`);
  }
  put(
    `trailer\n<< /Size ${infoId + 1} /Root 1 0 R /Info ${infoId} 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`,
  );

  const out = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** @param {string} fileName */
export function pdfFileNameFor(fileName) {
  const base = String(fileName || "").replace(/\.[^.]+$/, "") || "document";
  return `${base}.pdf`;
}

/**
 * @param {any} w
 * @param {number} widthMm
 * @param {number} heightMm
 * @param {(graphics: any, context: CanvasRenderingContext2D, width: number, height: number) => void} draw
 */
function drawPageToCanvas(w, widthMm, heightMm, draw) {
  const scale = RENDER_LONG_SIDE / Math.max(widthMm, heightMm);
  const pixelWidth = Math.max(1, Math.round(widthMm * scale));
  const pixelHeight = Math.max(1, Math.round(heightMm * scale));
  const canvas = /** @type {HTMLCanvasElement} */ (
    w.document.createElement("canvas")
  );
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const context = /** @type {CanvasRenderingContext2D | null} */ (
    canvas.getContext("2d")
  );
  if (!context) throw new Error("EuroOffice couldn't prepare the page image.");
  context.fillStyle = "#FFFFFF"; // color-scan: ignore-line -- printed page paper background
  context.fillRect(0, 0, pixelWidth, pixelHeight);
  const Graphics = w.AscCommon?.CGraphics;
  if (typeof Graphics !== "function") {
    throw new Error("EuroOffice's page renderer isn't available.");
  }
  const graphics = new Graphics();
  graphics.init(context, pixelWidth, pixelHeight, widthMm, heightMm);
  graphics.m_oFontManager = w.AscCommon?.g_fontManager;
  graphics.transform(1, 0, 0, 1, 0, 0);
  graphics.IsNoDrawingEmptyPlaceholderText = true;
  graphics.IsNoDrawingEmptyPlaceholder = true;
  graphics.isPrintMode = true;
  graphics.isSupportEditFeatures = () => false;
  draw(graphics, context, pixelWidth, pixelHeight);
  return canvas;
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {number} widthMm
 * @param {number} heightMm
 * @param {string} [mimeType]
 * @param {number} [quality]
 */
function pageFromCanvas(canvas, widthMm, heightMm, mimeType = "image/jpeg", quality = 0.92) {
  const dataUrl =
    mimeType === "image/png"
      ? canvas.toDataURL("image/png")
      : canvas.toDataURL(mimeType, quality);
  if (!dataUrl || dataUrl === "data:,") {
    throw new Error("EuroOffice couldn't prepare the page image.");
  }
  return {
    dataUrl,
    widthMm,
    heightMm,
    pixelWidth: canvas.width,
    pixelHeight: canvas.height,
  };
}

/**
 * @param {any} w
 * @param {any} options
 */
function readPrintOptions(w, options) {
  const advanced = options?.advancedOptions;
  let printType = null;
  let nativeOptions = null;
  let startPageIndex = null;
  let endPageIndex = null;
  try {
    if (advanced && typeof advanced.asc_getPrintType === "function") {
      printType = advanced.asc_getPrintType();
    }
  } catch {
    // ignore malformed options
  }
  try {
    if (advanced && typeof advanced.asc_getNativeOptions === "function") {
      nativeOptions = advanced.asc_getNativeOptions();
    }
  } catch {
    // ignore malformed options
  }
  try {
    if (advanced && typeof advanced.asc_getStartPageIndex === "function") {
      startPageIndex = advanced.asc_getStartPageIndex();
    }
  } catch {
    // ignore malformed options
  }
  try {
    if (advanced && typeof advanced.asc_getEndPageIndex === "function") {
      endPageIndex = advanced.asc_getEndPageIndex();
    }
  } catch {
    // ignore malformed options
  }
  const selectionType =
    w.Asc?.c_oAscPrintType?.Selection ?? 2;
  const startPage =
    startPageIndex == null ? NaN : Number(startPageIndex);
  const endPage = endPageIndex == null ? NaN : Number(endPageIndex);
  return {
    selection: printType === selectionType,
    nativeOptions: nativeOptions || null,
    advancedOptions: advanced || null,
    startPageIndex: Number.isFinite(startPage) ? startPage : null,
    endPageIndex: Number.isFinite(endPage) ? endPage : null,
  };
}

/**
 * @param {any} w
 * @param {any} api
 */
function editorKind(w, api) {
  const ids = w.AscCommon?.c_oEditorId || {};
  if (api.editorId === ids.Word) return "word";
  if (api.editorId === ids.Presentation) return "slide";
  if (api.editorId === ids.Spreadsheet) return "cell";
  if (api.wb && api.wb.printPreviewState) return "cell";
  if (api.WordControl?.m_oLogicDocument?.GetSlidesCount) return "slide";
  if (api.WordControl?.m_oDrawingDocument) return "word";
  return null;
}

/**
 * @param {any} w
 * @param {any} api
 * @param {{ selection: boolean, nativeOptions: any }} printOptions
 * @param {{ mimeType: string, quality: number }} renderOptions
 */
function renderWordPages(w, api, printOptions, renderOptions) {
  const drawing = api.WordControl?.m_oDrawingDocument;
  const logic = api.WordControl?.m_oLogicDocument;
  if (!drawing || !logic) {
    throw new Error("EuroOffice isn't ready yet. Try again in a moment.");
  }
  let pagesDrawing = drawing;
  let pagesLogic = logic;
  let generatedSelection = false;
  if (printOptions.selection) {
    if (typeof drawing.GenerateSelectionPrint !== "function") {
      throw new Error("EuroOffice can't print this selection.");
    }
    drawing.GenerateSelectionPrint();
    const printed = drawing.printedDocument;
    if (!printed?.DrawingDocument) {
      throw new Error("EuroOffice can't print this selection.");
    }
    pagesDrawing = printed.DrawingDocument;
    pagesLogic = pagesDrawing.m_oLogicDocument;
    generatedSelection = true;
  }
  try {
    const pageArray = pagesDrawing.m_arrPages || [];
    const calculated = Number(pagesDrawing.m_lCountCalculatePages) || 0;
    const declared = Number(pagesDrawing.m_lPagesCount) || 0;
    const total =
      (calculated && declared ? Math.min(calculated, declared) : declared || calculated) ||
      pageArray.length;
    const indices = parsePrintPageRange(
      printOptions.nativeOptions?.pages,
      total,
    );
    const pages = [];
    for (const pageIndex of indices) {
      const page = pageArray[pageIndex];
      if (!page) continue;
      const widthMm = Number(page.width_mm);
      const heightMm = Number(page.height_mm);
      if (!(widthMm > 0 && heightMm > 0)) continue;
      const canvas = drawPageToCanvas(w, widthMm, heightMm, (graphics) => {
        const oldViewMode = api.isViewMode;
        const oldShowMarks = api.ShowParaMarks;
        api.isViewMode = true;
        api.ShowParaMarks = false;
        try {
          pagesLogic.SetupBeforeNativePrint(
            { drawPlaceHolders: false, drawFormHighlight: false, isPrint: true },
            graphics,
          );
          pagesLogic.DrawPage(pageIndex, graphics);
          pagesLogic.RestoreAfterNativePrint();
        } finally {
          api.isViewMode = oldViewMode;
          api.ShowParaMarks = oldShowMarks;
        }
      });
      pages.push(
        pageFromCanvas(
          canvas,
          widthMm,
          heightMm,
          renderOptions.mimeType,
          renderOptions.quality,
        ),
      );
    }
    return pages;
  } finally {
    if (generatedSelection) {
      try {
        drawing.printedDocument = null;
      } catch {
        // best-effort cleanup
      }
    }
  }
}

/** @param {any} nativeOptions @param {number} widthMm @param {number} heightMm */
function slidePaperBox(nativeOptions, widthMm, heightMm) {
  const size = nativeOptions?.paperSize;
  let paperW = Number(
    typeof size === "object" && size !== null
      ? (size.w ?? size[0] ?? size.W)
      : NaN,
  );
  let paperH = Number(
    typeof size === "object" && size !== null
      ? (size.h ?? size[1] ?? size.H)
      : NaN,
  );
  if (!(paperW > 0 && paperH > 0)) return null;
  if (
    (paperW > paperH && widthMm < heightMm) ||
    (paperW < paperH && widthMm > heightMm)
  ) {
    [paperW, paperH] = [paperH, paperW];
  }
  return { widthMm: paperW, heightMm: paperH };
}

/**
 * @param {any} w
 * @param {any} api
 * @param {{ selection: boolean, nativeOptions: any }} printOptions
 * @param {{ mimeType: string, quality: number }} renderOptions
 */
function renderSlidePages(w, api, printOptions, renderOptions) {
  const logic = api.WordControl?.m_oLogicDocument;
  if (!logic) {
    throw new Error("EuroOffice isn't ready yet. Try again in a moment.");
  }
  const widthMm = Number(logic.GetWidthMM?.());
  const heightMm = Number(logic.GetHeightMM?.());
  if (!(widthMm > 0 && heightMm > 0)) {
    throw new Error("EuroOffice couldn't prepare any pages to print.");
  }
  const total =
    typeof logic.GetSlidesCount === "function"
      ? logic.GetSlidesCount()
      : logic.Slides?.length || 0;
  const indices = parsePrintPageRange(printOptions.nativeOptions?.pages, total);
  const paperBox = slidePaperBox(
    printOptions.nativeOptions,
    widthMm,
    heightMm,
  );
  const pages = [];
  for (const pageIndex of indices) {
    if (
      printOptions.selection &&
      !logic.IsMasterMode?.() &&
      !api.WordControl?.Thumbnails?.isSelectedPage?.(pageIndex)
    ) {
      continue;
    }
    const slideCanvas = drawPageToCanvas(
      w,
      widthMm,
      heightMm,
      (graphics) => {
        logic.DrawPage(pageIndex, graphics);
      },
    );
    if (!paperBox) {
      pages.push(
        pageFromCanvas(
          slideCanvas,
          widthMm,
          heightMm,
          renderOptions.mimeType,
          renderOptions.quality,
        ),
      );
      continue;
    }
    const paperCanvas = drawPageToCanvas(
      w,
      paperBox.widthMm,
      paperBox.heightMm,
      () => {
        /* paper background only; slide is drawn below */
      },
    );
    const context = paperCanvas.getContext("2d");
    if (context) {
      const slideAspect = widthMm / heightMm;
      const paperAspect = paperBox.widthMm / paperBox.heightMm;
      let drawWidth = paperCanvas.width;
      let drawHeight = paperCanvas.height;
      if (slideAspect > paperAspect) {
        drawHeight = drawWidth / slideAspect;
      } else {
        drawWidth = drawHeight * slideAspect;
      }
      context.drawImage(
        slideCanvas,
        (paperCanvas.width - drawWidth) / 2,
        (paperCanvas.height - drawHeight) / 2,
        drawWidth,
        drawHeight,
      );
    }
    pages.push(
      pageFromCanvas(
        paperCanvas,
        paperBox.widthMm,
        paperBox.heightMm,
        renderOptions.mimeType,
        renderOptions.quality,
      ),
    );
  }
  return pages;
}

/**
 * @param {any} w
 * @param {any} api
 * @param {{ selection: boolean, nativeOptions: any, advancedOptions: any, startPageIndex: number | null, endPageIndex: number | null }} printOptions
 * @param {{ mimeType: string, quality: number }} renderOptions
 */
function renderCellPages(w, api, printOptions, renderOptions) {
  const workbook = api.wb;
  const State = w.AscCommonExcel?.CPrintPreviewState;
  const DrawingContext = w.Asc?.DrawingContext;
  if (!workbook || typeof State !== "function" || typeof DrawingContext !== "function") {
    throw new Error("EuroOffice's print preview isn't available.");
  }
  const doc = w.document;
  const previousState = workbook.printPreviewState;
  const savedZoom = workbook.getZoom?.();
  const savedActive = workbook.model?.getActive?.();
  const dpr =
    Number(w.AscCommon?.AscBrowser?.retinaPixelRatio) ||
    Number(w.devicePixelRatio) ||
    1;
  const side = Math.max(320, Math.round(RENDER_LONG_SIDE / Math.min(Math.max(dpr, 1), 3)));
  const temp = doc.createElement("div");
  temp.id = `luna-print-preview-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  temp.style.cssText =
    `position:fixed;left:-100000px;top:0;width:${side}px;height:${side}px;` +
    "visibility:hidden;pointer-events:none;";
  doc.body.appendChild(temp);
  const canvas = doc.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  temp.appendChild(canvas);
  const state = new State(workbook);
  const context = new DrawingContext({
    canvas,
    units: 0,
    fmgrGraphics: workbook.fmgrGraphics,
    font: workbook.m_oFont,
  });
  state.setCtx(context);
  state.isDrawPrintPreview = true;
  state.init();
  workbook.printPreviewState = state;
  try {
    const pagesData = workbook.calcPagesPrint(printOptions.advancedOptions);
    state.setPages(pagesData);
    state.setAdvancedOptions(printOptions.advancedOptions);
    state.isDrawPrintPreview = false;
    const pageList = pagesData?.arrPages || [];
    let indices = parsePrintPageRange(
      printOptions.nativeOptions?.pages,
      pageList.length,
    );
    if (
      printOptions.startPageIndex != null ||
      printOptions.endPageIndex != null
    ) {
      const first = Math.max(0, printOptions.startPageIndex ?? 0);
      const last =
        printOptions.endPageIndex == null
          ? pageList.length - 1
          : printOptions.endPageIndex;
      indices = indices.filter((index) => index >= first && index <= last);
    }
    const pages = [];
    for (const pageIndex of indices) {
      const pageData = pageList[pageIndex];
      if (!pageData) continue;
      const widthMm =
        Number(pageData.pageWidth) || Number(w.AscCommon?.c_oAscPrintDefaultSettings?.PageWidth) || 210;
      const heightMm =
        Number(pageData.pageHeight) || Number(w.AscCommon?.c_oAscPrintDefaultSettings?.PageHeight) || 297;
      state.setPage(pageIndex, true);
      workbook.printSheetPrintPreview(pageIndex);
      pages.push(
        pageFromCanvas(
          canvas,
          widthMm,
          heightMm,
          renderOptions.mimeType,
          renderOptions.quality,
        ),
      );
    }
    return pages;
  } finally {
    workbook.printPreviewState = previousState;
    try {
      if (savedActive != null) workbook.model?.setActive?.(savedActive);
      if (typeof savedZoom === "number") workbook.changeZoom?.(savedZoom, true);
      workbook.drawWS?.();
    } catch {
      // keep the editor usable even if restore hooks differ
    }
    if (temp.parentNode) temp.parentNode.removeChild(temp);
  }
}

/**
 * Render the current live editor document to page images.
 * @param {HTMLIFrameElement | null} iframe
 * @param {any} options the editor's asc_CDownloadOptions
 * @param {{ mimeType?: string, quality?: number }} [renderOptions]
 * @returns {{ pages: Array<{ dataUrl: string, widthMm: number, heightMm: number, pixelWidth: number, pixelHeight: number }>, kind: string }}
 */
function renderEuroOfficePages(iframe, options, renderOptions = {}) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const api = w?.Asc?.editor;
  if (!w || !api) {
    throw new Error("EuroOffice isn't ready yet. Try again in a moment.");
  }
  // Before the document has finished loading the SDK still has page objects
  // but nothing laid out yet: rendering now would hand back blank pages.
  if (api.isDocumentLoadComplete !== true) {
    throw new Error("EuroOffice is still opening this document. Try again in a moment.");
  }
  const printOptions = readPrintOptions(w, options);
  const kind = editorKind(w, api);
  if (!kind) throw new Error("EuroOffice can't print this document.");
  const mimeType =
    renderOptions.mimeType === "image/png" ? "image/png" : "image/jpeg";
  const quality = Number.isFinite(renderOptions.quality)
    ? Number(renderOptions.quality)
    : 0.92;
  const resolvedOptions = { mimeType, quality };
  let pages;
  if (kind === "word") pages = renderWordPages(w, api, printOptions, resolvedOptions);
  else if (kind === "slide") pages = renderSlidePages(w, api, printOptions, resolvedOptions);
  else pages = renderCellPages(w, api, printOptions, resolvedOptions);
  if (!pages.length) {
    throw new Error("EuroOffice couldn't prepare any pages to print.");
  }
  return { pages, kind };
}

/**
 * Render the current live editor document to print-ready page images.
 * @param {HTMLIFrameElement | null} iframe
 * @param {any} options the editor's asc_CDownloadOptions
 */
export function renderEuroOfficePrintPages(iframe, options) {
  return renderEuroOfficePages(iframe, options).pages;
}

/**
 * Pack rendered page images into a zip archive (what the editor's JPG/PNG
 * Download as entries produce).
 * @param {Array<{ dataUrl: string }>} pages
 * @param {"jpg" | "png"} format
 * @param {string | null} [kind]
 * @returns {Blob}
 */
export function buildEuroOfficeImageZip(pages, format = "jpg", kind = null) {
  if (!pages?.length) throw new Error("No pages to export.");
  const ext = format === "png" ? "png" : "jpg";
  const prefix = kind === "slide" ? "Slide" : "Page";
  return buildStoreZip(
    pages.map((page, index) => [
      `${prefix} ${index + 1}.${ext}`,
      decodeDataUrl(page.dataUrl),
    ]),
  );
}

/** @param {string} fileName */
function zipFileNameFor(fileName) {
  const base = String(fileName || "").replace(/\.[^.]+$/, "") || "document";
  return `${base}.zip`;
}

/**
 * Render the document and show the browser's print dialog through the
 * editor's own `asc_onPrintUrl` host hook.
 * @param {HTMLIFrameElement | null} iframe
 * @param {any} options
 * @param {string} [fileName]
 */
export function printEuroOfficePages(iframe, options, fileName) {
  const w = /** @type {any} */ (iframe?.contentWindow);
  const api = w?.Asc?.editor;
  if (!api || typeof api.sendEvent !== "function") {
    throw new Error("EuroOffice isn't ready yet. Try again in a moment.");
  }
  const pages = renderEuroOfficePrintPages(iframe, options);
  const html = buildPrintHtml(pages, fileName);
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  api.sendEvent("asc_onPrintUrl", url);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { pages: pages.length, url };
}

/**
 * Render the document and download it as a PDF.
 * @param {HTMLIFrameElement | null} iframe
 * @param {string} fileName
 * @param {any} options
 */
export function downloadEuroOfficePdf(iframe, fileName, options) {
  const pages = renderEuroOfficePrintPages(iframe, options);
  const bytes = buildPrintPdf(pages, fileName);
  const blob = new Blob([/** @type {BlobPart} */ (bytes)], {
    type: "application/pdf",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = pdfFileNameFor(fileName);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { pages: pages.length, bytes: bytes.byteLength };
}

/**
 * Render the document pages and download them as a zip of JPG/PNG images.
 * @param {HTMLIFrameElement | null} iframe
 * @param {string} fileName
 * @param {any} options
 * @param {"jpg" | "png"} [format]
 */
export function downloadEuroOfficeImages(iframe, fileName, options, format = "jpg") {
  const ext = format === "png" ? "png" : "jpg";
  const { pages, kind } = renderEuroOfficePages(iframe, options, {
    mimeType: ext === "png" ? "image/png" : "image/jpeg",
    quality: 0.92,
  });
  const zip = buildEuroOfficeImageZip(pages, ext, kind);
  const blob = new Blob([zip], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = zipFileNameFor(fileName);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { pages: pages.length, bytes: blob.size };
}
