import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./euroOfficePrint.js", async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    printEuroOfficePages: vi.fn(),
    downloadEuroOfficePdf: vi.fn(),
  };
});

import { patchEuroOfficeDownloadAs } from "./euroOfficeApi.js";
import {
  downloadEuroOfficePdf,
  printEuroOfficePages,
} from "./euroOfficePrint.js";

function makeApi() {
  return {
    asc_DownloadAs: vi.fn(),
    asc_Print: vi.fn(),
    sendEvent: vi.fn(),
  };
}

function makeIframe(api) {
  return /** @type {any} */ ({
    contentWindow: {
      Asc: {
        editor: api,
        c_oAscError: { ID: { Unknown: 0 }, Level: { NoCritical: 0 } },
      },
    },
  });
}

describe("patchEuroOfficeDownloadAs print wiring", () => {
  beforeEach(() => {
    vi.mocked(printEuroOfficePages).mockReset();
    vi.mocked(downloadEuroOfficePdf).mockReset();
  });

  it("routes Ctrl+P / Print through the client-side print pipeline", () => {
    const api = makeApi();
    const stockPrint = api.asc_Print;
    const iframe = makeIframe(api);
    patchEuroOfficeDownloadAs(iframe, "docs/Report.docx");
    const options = { fileType: 513, advancedOptions: {} };
    api.asc_Print(options);
    expect(printEuroOfficePages).toHaveBeenCalledWith(
      iframe,
      options,
      "docs/Report.docx",
    );
    expect(stockPrint).not.toHaveBeenCalled();
    expect(api.asc_Print).not.toBe(stockPrint);
  });

  it("routes PDF and PDF/A downloads through the local PDF builder", () => {
    const api = makeApi();
    const stockDownload = api.asc_DownloadAs;
    const iframe = makeIframe(api);
    patchEuroOfficeDownloadAs(iframe, "Report.docx");
    for (const fileType of [513, 521]) {
      const options = { fileType };
      api.asc_DownloadAs(options);
      expect(downloadEuroOfficePdf).toHaveBeenLastCalledWith(
        iframe,
        "Report.docx",
        options,
      );
    }
    expect(stockDownload).not.toHaveBeenCalled();
  });

  it("reports print and PDF failures through the editor error event", () => {
    const api = makeApi();
    const iframe = makeIframe(api);
    patchEuroOfficeDownloadAs(iframe, "Report.docx");
    vi.mocked(printEuroOfficePages).mockImplementationOnce(() => {
      throw new Error("render failed");
    });
    vi.mocked(downloadEuroOfficePdf).mockImplementationOnce(() => {
      throw new Error("pdf failed");
    });
    expect(() => api.asc_Print({})).not.toThrow();
    expect(api.sendEvent).toHaveBeenLastCalledWith("asc_onError", 0, 0);
    expect(() => api.asc_DownloadAs({ fileType: 513 })).not.toThrow();
    expect(api.sendEvent).toHaveBeenCalledTimes(2);
  });

  it("installs once per editor instance", () => {
    const api = makeApi();
    const iframe = makeIframe(api);
    patchEuroOfficeDownloadAs(iframe, "Report.docx");
    const first = api.asc_Print;
    patchEuroOfficeDownloadAs(iframe, "Report.docx");
    expect(api.asc_Print).toBe(first);
  });

  it("leaves unknown download types on the stock path", () => {
    const stockDownload = vi.fn();
    const api = makeApi();
    api.asc_DownloadAs = stockDownload;
    const iframe = makeIframe(api);
    patchEuroOfficeDownloadAs(iframe, "photo.png");
    const options = { fileType: 999 };
    api.asc_DownloadAs(options);
    expect(stockDownload).toHaveBeenCalledWith(options);
    expect(downloadEuroOfficePdf).not.toHaveBeenCalled();
  });
});
