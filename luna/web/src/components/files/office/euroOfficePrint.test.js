import { describe, expect, it, vi } from "vitest";
import { listZipEntries, readZipEntry } from "../../../lib/archiveReader.js";
import {
  buildEuroOfficeImageZip,
  buildPrintHtml,
  buildPrintPdf,
  euroOfficeImageFormat,
  isEuroOfficePdfFileType,
  parsePrintPageRange,
  pdfFileNameFor,
  renderEuroOfficePrintPages,
} from "./euroOfficePrint.js";

const FAKE_JPEG_DATA_URL = "data:image/jpeg;base64,/9j/2Q==";
const FAKE_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

function makeFakeCanvas() {
  return {
    width: 0,
    height: 0,
    style: {},
    getContext: () => ({
      fillStyle: "",
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    }),
    toDataURL: () => FAKE_JPEG_DATA_URL,
  };
}

function makeFakeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    style: {},
    id: "",
    children: [],
    parentNode: null,
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      child.parentNode = null;
      return child;
    },
    getContext: () => undefined,
  };
}

function makeFakeDocument() {
  const elements = [];
  const body = makeFakeElement("body");
  return {
    body,
    elements,
    createElement(tag) {
      const el = tag === "canvas" ? makeFakeCanvas() : makeFakeElement(tag);
      elements.push(el);
      return el;
    },
  };
}

describe("parsePrintPageRange", () => {
  it("returns every page for unset or 'all' ranges", () => {
    expect(parsePrintPageRange(undefined, 3)).toEqual([0, 1, 2]);
    expect(parsePrintPageRange("all", 3)).toEqual([0, 1, 2]);
    expect(parsePrintPageRange("", 3)).toEqual([0, 1, 2]);
    expect(parsePrintPageRange("all", 0)).toEqual([]);
  });

  it("parses single pages, ranges and lists into sorted zero-based indexes", () => {
    expect(parsePrintPageRange("2", 5)).toEqual([1]);
    expect(parsePrintPageRange("1-3,5", 6)).toEqual([0, 1, 2, 4]);
    expect(parsePrintPageRange("3-1", 3)).toEqual([0, 1, 2]);
    expect(parsePrintPageRange("2-", 4)).toEqual([1, 2, 3]);
    expect(parsePrintPageRange("2, 2, 4", 5)).toEqual([1, 3]);
  });

  it("clips out-of-range pages and falls back to all for invalid input", () => {
    expect(parsePrintPageRange("0-2", 3)).toEqual([0, 1]);
    expect(parsePrintPageRange("9", 3)).toEqual([0, 1, 2]);
    expect(parsePrintPageRange("nonsense", 3)).toEqual([0, 1, 2]);
  });
});

describe("isEuroOfficePdfFileType", () => {
  it("matches the editor's PDF and PDF/A file types only", () => {
    expect(isEuroOfficePdfFileType(513)).toBe(true);
    expect(isEuroOfficePdfFileType(521)).toBe(true);
    expect(isEuroOfficePdfFileType(65)).toBe(false);
    expect(isEuroOfficePdfFileType(undefined)).toBe(false);
  });
});

describe("euroOfficeImageFormat", () => {
  it("maps only the editor's JPG and PNG file types", () => {
    expect(euroOfficeImageFormat(1025)).toBe("jpg");
    expect(euroOfficeImageFormat(1029)).toBe("png");
    expect(euroOfficeImageFormat(513)).toBeNull();
    expect(euroOfficeImageFormat(undefined)).toBeNull();
  });
});

describe("buildEuroOfficeImageZip", () => {
  it("zips rendered page images with readable names", async () => {
    const blob = buildEuroOfficeImageZip(
      [{ dataUrl: FAKE_JPEG_DATA_URL }, { dataUrl: FAKE_JPEG_DATA_URL }],
      "jpg",
      "slide",
    );
    const buf = await blob.arrayBuffer();
    const entries = listZipEntries(buf);
    expect(entries.map((entry) => entry.name)).toEqual([
      "Slide 1.jpg",
      "Slide 2.jpg",
    ]);
    const first = await readZipEntry(buf, entries[0]);
    expect(Array.from(first)).toEqual(Array.from(FAKE_JPEG_BYTES));
    const docZip = buildEuroOfficeImageZip(
      [{ dataUrl: FAKE_JPEG_DATA_URL }],
      "png",
      "word",
    );
    expect(
      listZipEntries(await docZip.arrayBuffer()).map((entry) => entry.name),
    ).toEqual(["Page 1.png"]);
  });

  it("refuses an empty page list", () => {
    expect(() => buildEuroOfficeImageZip([])).toThrow(/no pages/i);
  });
});

describe("buildPrintPdf", () => {
  it("builds a valid multi-page image-backed PDF with xref offsets", () => {
    const bytes = buildPrintPdf(
      [
        {
          dataUrl: FAKE_JPEG_DATA_URL,
          widthMm: 210,
          heightMm: 297,
          pixelWidth: 1240,
          pixelHeight: 1754,
        },
        {
          dataUrl: FAKE_JPEG_DATA_URL,
          widthMm: 297,
          heightMm: 210,
          pixelWidth: 1754,
          pixelHeight: 1240,
        },
      ],
      "Report.docx",
    );
    const raw = new TextDecoder("latin1").decode(bytes);
    expect(raw.startsWith("%PDF-1.4\n")).toBe(true);
    expect(raw).toContain("/Type /Catalog /Pages 2 0 R");
    expect(raw).toContain("/Count 2");
    expect(raw).toContain("/MediaBox [0 0 595.276 841.890]");
    expect(raw).toContain("/MediaBox [0 0 841.890 595.276]");
    expect(raw).toContain("/Subtype /Image /Width 1240 /Height 1754");
    expect(raw).toContain("/Filter /DCTDecode");
    expect(raw).toContain("/Title <FEFF005200650070006F00720074002E0064006F00630078>");
    expect(raw.trimEnd().endsWith("%%EOF")).toBe(true);
    // The JPEG payload is embedded verbatim.
    let jpegAt = -1;
    for (let i = 0; i <= bytes.length - FAKE_JPEG_BYTES.length; i++) {
      if (FAKE_JPEG_BYTES.every((b, j) => bytes[i + j] === b)) {
        jpegAt = i;
        break;
      }
    }
    expect(jpegAt).toBeGreaterThan(-1);
    // Every xref offset points at an object header.
    const xrefStart = Number(raw.match(/startxref\n(\d+)/)?.[1]);
    const xref = raw.slice(xrefStart);
    expect(xref.startsWith("xref\n0 ")).toBe(true);
    const entries = xref.split("\n").slice(3, 12);
    expect(entries).toHaveLength(9);
    for (const entry of entries) {
      const match = entry.match(/^(\d{10}) 00000 n ?$/);
      expect(match).toBeTruthy();
      if (match) {
        const offset = Number(match[1]);
        expect(raw.slice(offset)).toMatch(/^\d+ 0 obj\n/);
      }
    }
  });

  it("refuses an empty page list", () => {
    expect(() => buildPrintPdf([])).toThrow(/no pages/i);
  });
});

describe("buildPrintHtml", () => {
  it("emits one sized page block per page and escapes the title", () => {
    const html = buildPrintHtml(
      [
        { dataUrl: FAKE_JPEG_DATA_URL, widthMm: 338.667, heightMm: 190.5 },
        { dataUrl: FAKE_JPEG_DATA_URL, widthMm: 210, heightMm: 297 },
      ],
      'My <Report> & "Notes"',
    );
    expect(html.match(/class="page page-/g)).toHaveLength(2);
    expect(html).toContain('title>My &lt;Report&gt; &amp; &quot;Notes&quot;');
    expect(html).toContain("@page{margin:0}");
    expect(html).toContain(
      "@page luna-page-0{size:338.667mm 190.500mm;margin:0}",
    );
    expect(html).toContain(
      "@page luna-page-1{size:210.000mm 297.000mm;margin:0}",
    );
    expect(html).toContain("style=\"page:luna-page-0;width:338.667mm;height:190.500mm\"");
    expect(html).toContain("page-break-after:always");
  });
});

describe("pdfFileNameFor", () => {
  it("swaps the extension for .pdf", () => {
    expect(pdfFileNameFor("Report.docx")).toBe("Report.pdf");
    expect(pdfFileNameFor("noext")).toBe("noext.pdf");
    expect(pdfFileNameFor("")).toBe("document.pdf");
  });
});

describe("renderEuroOfficePrintPages", () => {
  it("refuses to render while the document is still loading", () => {
    const api = { editorId: 0, isDocumentLoadComplete: false };
    const iframe = { contentWindow: { Asc: { editor: api } } };
    expect(() =>
      renderEuroOfficePrintPages(/** @type {any} */ (iframe), {}),
    ).toThrow(/still opening/i);
  });

  it("renders selected word pages through CGraphics and restores print state", () => {
    const fakeDocument = makeFakeDocument();
    const graphicsInstances = [];
    class FakeGraphics {
      constructor() {
        this.init = vi.fn();
        this.transform = vi.fn();
        graphicsInstances.push(this);
      }
    }
    const logic = {
      SetupBeforeNativePrint: vi.fn(),
      DrawPage: vi.fn(),
      RestoreAfterNativePrint: vi.fn(),
    };
    const drawing = {
      m_arrPages: [
        { width_mm: 210, height_mm: 297 },
        { width_mm: 297, height_mm: 210 },
      ],
      m_lPagesCount: 2,
      m_lCountCalculatePages: 2,
    };
    const api = {
      editorId: 0,
      isDocumentLoadComplete: true,
      isViewMode: false,
      ShowParaMarks: true,
      WordControl: { m_oDrawingDocument: drawing, m_oLogicDocument: logic },
    };
    const w = {
      document: fakeDocument,
      Asc: { editor: api, c_oAscPrintType: { Selection: 2 } },
      AscCommon: {
        CGraphics: FakeGraphics,
        g_fontManager: {},
        c_oEditorId: { Word: 0, Spreadsheet: 1, Presentation: 2 },
      },
    };
    const iframe = { contentWindow: w };
    const pages = renderEuroOfficePrintPages(/** @type {any} */ (iframe), {
      advancedOptions: {
        asc_getPrintType: () => 0,
        asc_getNativeOptions: () => ({ pages: "2" }),
      },
    });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({
      dataUrl: FAKE_JPEG_DATA_URL,
      widthMm: 297,
      heightMm: 210,
      pixelWidth: 1800,
      pixelHeight: 1273,
    });
    expect(logic.SetupBeforeNativePrint).toHaveBeenCalledWith(
      { drawPlaceHolders: false, drawFormHighlight: false, isPrint: true },
      graphicsInstances[0],
    );
    expect(logic.DrawPage).toHaveBeenCalledWith(1, graphicsInstances[0]);
    expect(logic.RestoreAfterNativePrint).toHaveBeenCalled();
    expect(graphicsInstances[0].isPrintMode).toBe(true);
    expect(api.isViewMode).toBe(false);
    expect(api.ShowParaMarks).toBe(true);
  });

  it("renders print selection from GenerateSelectionPrint's document", () => {
    const fakeDocument = makeFakeDocument();
    class FakeGraphics {
      init() {}
      transform() {}
    }
    const selectionLogic = {
      SetupBeforeNativePrint: vi.fn(),
      DrawPage: vi.fn(),
      RestoreAfterNativePrint: vi.fn(),
    };
    const selectionDrawing = {
      m_arrPages: [{ width_mm: 210, height_mm: 297 }],
      m_lPagesCount: 1,
      m_lCountCalculatePages: 1,
      m_oLogicDocument: selectionLogic,
    };
    const drawing = {
      printedDocument: null,
      GenerateSelectionPrint: vi.fn(function () {
        drawing.printedDocument = { DrawingDocument: selectionDrawing };
      }),
    };
    const api = {
      editorId: 0,
      isDocumentLoadComplete: true,
      WordControl: {
        m_oDrawingDocument: drawing,
        m_oLogicDocument: { DrawPage: vi.fn() },
      },
    };
    const w = {
      document: fakeDocument,
      Asc: { editor: api, c_oAscPrintType: { Selection: 2 } },
      AscCommon: {
        CGraphics: FakeGraphics,
        g_fontManager: {},
        c_oEditorId: { Word: 0, Spreadsheet: 1, Presentation: 2 },
      },
    };
    const pages = renderEuroOfficePrintPages(
      /** @type {any} */ ({ contentWindow: w }),
      {
        advancedOptions: {
          asc_getPrintType: () => 2,
          asc_getNativeOptions: () => null,
        },
      },
    );
    expect(pages).toHaveLength(1);
    expect(drawing.GenerateSelectionPrint).toHaveBeenCalled();
    expect(selectionLogic.DrawPage).toHaveBeenCalled();
    expect(drawing.printedDocument).toBeNull();
  });

  it("renders slide pages and lays them onto the selected paper size", () => {
    const fakeDocument = makeFakeDocument();
    class FakeGraphics {
      init() {}
      transform() {}
    }
    const logic = {
      GetWidthMM: () => 254,
      GetHeightMM: () => 142.875,
      GetSlidesCount: () => 2,
      DrawPage: vi.fn(),
      IsMasterMode: () => false,
    };
    const api = {
      editorId: 2,
      isDocumentLoadComplete: true,
      WordControl: { m_oLogicDocument: logic, Thumbnails: { isSelectedPage: () => true } },
    };
    const w = {
      document: fakeDocument,
      Asc: { editor: api, c_oAscPrintType: { Selection: 2 } },
      AscCommon: {
        CGraphics: FakeGraphics,
        g_fontManager: {},
        c_oEditorId: { Word: 0, Spreadsheet: 1, Presentation: 2 },
      },
    };
    const pages = renderEuroOfficePrintPages(
      /** @type {any} */ ({ contentWindow: w }),
      {
        advancedOptions: {
          asc_getPrintType: () => 0,
          asc_getNativeOptions: () => ({ paperSize: { w: 210, h: 297 } }),
        },
      },
    );
    // The paper is rotated to match the landscape slide.
    expect(pages).toHaveLength(2);
    expect(pages[0]).toMatchObject({ widthMm: 297, heightMm: 210 });
    expect(logic.DrawPage).toHaveBeenCalledTimes(2);
  });

  it("renders spreadsheet print preview pages and restores workbook state", () => {
    const fakeDocument = makeFakeDocument();
    const previousState = { previous: true };
    const workbook = {
      printPreviewState: previousState,
      fmgrGraphics: [],
      m_oFont: {},
      getZoom: () => 1.25,
      model: { getActive: () => 2, setActive: vi.fn() },
      changeZoom: vi.fn(),
      drawWS: vi.fn(),
      calcPagesPrint: vi.fn(() => ({
        arrPages: [
          { pageWidth: 210, pageHeight: 297 },
          { pageWidth: 297, pageHeight: 210 },
        ],
      })),
      printSheetPrintPreview: vi.fn(),
    };
    class FakeState {
      constructor(wb) {
        this.wb = wb;
        this.start = false;
        this.activePage = null;
        this.sheetsProps = null;
      }
      setCtx(ctx) {
        this.ctx = ctx;
      }
      init() {
        this.start = true;
      }
      setPages(pages) {
        this.pages = pages;
      }
      setAdvancedOptions(options) {
        this.advancedOptions = options;
      }
      setPage(index) {
        this.activePage = index;
      }
    }
    class FakeDrawingContext {
      constructor(options) {
        this.options = options;
        this.canvas = options.canvas;
      }
    }
    const api = {
      editorId: 1,
      isDocumentLoadComplete: true,
      wb: workbook,
    };
    const w = {
      document: fakeDocument,
      devicePixelRatio: 1,
      Asc: {
        editor: api,
        DrawingContext: FakeDrawingContext,
        c_oAscPrintType: { Selection: 2 },
      },
      AscCommon: {
        c_oEditorId: { Word: 0, Spreadsheet: 1, Presentation: 2 },
        c_oAscPrintDefaultSettings: { PageWidth: 210, PageHeight: 297 },
      },
      AscCommonExcel: { CPrintPreviewState: FakeState },
    };
    const advancedOptions = {
      asc_getPrintType: () => 0,
      asc_getNativeOptions: () => ({ pages: "1-2" }),
    };
    const pages = renderEuroOfficePrintPages(
      /** @type {any} */ ({ contentWindow: w }),
      { advancedOptions },
    );
    expect(pages).toHaveLength(2);
    expect(pages[0]).toMatchObject({ widthMm: 210, heightMm: 297 });
    expect(pages[1]).toMatchObject({ widthMm: 297, heightMm: 210 });
    expect(workbook.calcPagesPrint).toHaveBeenCalledWith(advancedOptions);
    expect(workbook.printSheetPrintPreview).toHaveBeenCalledWith(0);
    expect(workbook.printSheetPrintPreview).toHaveBeenCalledWith(1);
    expect(workbook.printPreviewState).toBe(previousState);
    expect(workbook.model.setActive).toHaveBeenCalledWith(2);
    expect(workbook.changeZoom).toHaveBeenCalledWith(1.25, true);
    expect(workbook.drawWS).toHaveBeenCalled();
    expect(fakeDocument.body.children).toHaveLength(0);
  });
});
