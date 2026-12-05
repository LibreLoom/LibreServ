import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import EuroOfficeHost from "./EuroOfficeHost.jsx";
import { FileSourceProvider, driveSource } from "../../../lib/fileSource.jsx";
import {
  createEuroOfficeSession,
  ensureOfficeBundle,
  isEuroOfficeApiUrlCurrent,
  loadEuroOfficeDocsApi,
  EuroOfficeUnavailableError,
  saveEuroOfficeDocument,
  downloadEuroOfficeDocument,
  watchEuroOfficeSocket,
} from "./euroOfficeApi.js";
import { CollabSocket } from "./collabSocket.js";

// The DocsAPI/editor boundary is stubbed: the DocEditor class is a fake that
// records its config, and the api helpers are spied so the test can see which
// source the host hands to session/content/save plumbing.
const apiMocks = vi.hoisted(() => ({
  editors: /** @type {any[]} */ ([]),
  resolvedTheme: "light",
}));

vi.mock("./euroOfficeApi.js", async (importOriginal) => {
  const real = /** @type {any} */ (await importOriginal());
  class FakeDocEditor {
    /**
     * @param {string} _id
     * @param {any} config
     */
    constructor(_id, config) {
      apiMocks.editors.push(config);
      // DocsAPI replaces the placeholder with a frame; the fake just marks it.
      const node = document.getElementById(_id);
      if (node) node.dataset.fakeEditor = "1";
    }
    destroyEditor() {}
  }
  return {
    ...real,
    createEuroOfficeSession: vi.fn(),
    ensureOfficeBundle: vi.fn(async () => ({ converted: false })),
    isEuroOfficeApiUrlCurrent: vi.fn(async () => true),
    loadEuroOfficeDocsApi: vi.fn(async () => ({ DocEditor: FakeDocEditor })),
    watchEuroOfficeFocus: vi.fn(() => () => {}),
    watchEuroOfficeChanges: vi.fn(() => () => {}),
    watchEuroOfficeSaved: vi.fn(() => () => {}),
    watchEuroOfficeSocket: vi.fn(() => () => {}),
    patchEuroOfficeDownloadAs: vi.fn(),
    patchEuroOfficeReconnect: vi.fn(),
    patchEuroOfficeSaveState: vi.fn(),
    saveEuroOfficeDocument: vi.fn(async () => ({})),
    downloadEuroOfficeDocument: vi.fn(async () => {}),
    requestEuroOfficeSaveLock: vi.fn(async () => true),
    releaseEuroOfficeSaveLock: vi.fn(),
    restoreEuroOfficeEditing: vi.fn(),
    emitEuroOfficeSaved: vi.fn(),
  };
});

vi.mock("./collabSocket.js", () => ({
  CollabSocket: vi.fn(function () {
    return { onMessage: null, connect: vi.fn(), close: vi.fn() };
  }),
}));

vi.mock("@libreloom/ui/hooks/useTheme.jsx", () => ({
  useTheme: () => ({ resolvedTheme: apiMocks.resolvedTheme }),
}));

/** @param {Record<string, any>} [over] */
function session(over = {}) {
  return {
    key: "k1",
    title: "Report.docx",
    file_type: "docx",
    document_type: "word",
    can_write: true,
    token: "jwt-1",
    bundle_url: "/s/office-bundle/k1",
    document_url: "/doc",
    user: { id: "u1", name: "Max" },
    ...over,
  };
}

function lastEditor() {
  return apiMocks.editors[apiMocks.editors.length - 1];
}

describe("EuroOfficeHost source plumbing", () => {
  beforeEach(() => {
    apiMocks.editors.length = 0;
    apiMocks.resolvedTheme = "light";
    vi.mocked(createEuroOfficeSession).mockReset().mockResolvedValue(session());
    vi.mocked(ensureOfficeBundle).mockClear();
    vi.mocked(isEuroOfficeApiUrlCurrent).mockReset().mockResolvedValue(true);
    vi.mocked(loadEuroOfficeDocsApi).mockClear();
    vi.mocked(CollabSocket).mockClear();
  });

  it("opens a member session through the drive source and mounts edit mode", async () => {
    render(
      <EuroOfficeHost driveId="d1" path="docs/Report.docx" canWrite />,
    );
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledWith(
      "d1",
      "docs/Report.docx",
      driveSource,
    );
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenCalledWith(
      "d1",
      "docs/Report.docx",
      expect.objectContaining({ key: "k1" }),
      driveSource,
    );
    expect(lastEditor().editorConfig.mode).toBe("edit");
    expect(lastEditor().token).toBe("jwt-1");
    expect(vi.mocked(CollabSocket)).toHaveBeenCalled();
  });

  it("opens the editor in the modern light theme", async () => {
    render(<EuroOfficeHost driveId="d1" path="docs/Report.docx" />);
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(lastEditor().editorConfig.customization.uiTheme).toBe("theme-white");
  });

  it("opens the editor in the modern dark theme", async () => {
    apiMocks.resolvedTheme = "dark";
    render(<EuroOfficeHost driveId="d1" path="docs/Report.docx" />);
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(lastEditor().editorConfig.customization.uiTheme).toBe("theme-night");
  });

  it("opens a guest session through the share source without a presence socket", async () => {
    const source = /** @type {any} */ ({
      ...driveSource,
      kind: "share",
      guest: true,
      collab: false,
      token: "tok",
      officeSession: vi.fn(async () => session({ user: { id: "guest:1", name: "Guest" } })),
      downloadHref: () => "/s/tok/file?download=1",
    });
    vi.mocked(createEuroOfficeSession).mockResolvedValue(
      session({ user: { id: "guest:1", name: "Guest" } }),
    );
    render(
      <FileSourceProvider source={source}>
        <EuroOfficeHost driveId="tok" path="Report.docx" canWrite />
      </FileSourceProvider>,
    );
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledWith(
      "tok",
      "Report.docx",
      source,
    );
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenCalledWith(
      "tok",
      "Report.docx",
      expect.objectContaining({ key: "k1" }),
      source,
    );
    // The session's guest identity wins — not any ambient signed-in user.
    expect(lastEditor().editorConfig.user.id).toBe("guest:1");
    expect(vi.mocked(CollabSocket)).not.toHaveBeenCalled();
  });

  it("mounts view mode and skips save wiring when the session is read-only", async () => {
    vi.mocked(createEuroOfficeSession).mockResolvedValue(session({ can_write: false }));
    const onRegisterSave = vi.fn();
    render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onRegisterSave={onRegisterSave}
      />,
    );
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(lastEditor().editorConfig.mode).toBe("view");
    expect(lastEditor().document.permissions.edit).toBe(false);
    expect(onRegisterSave).not.toHaveBeenCalled();
  });

  it("reports a missing pack through onUnavailable", async () => {
    vi.mocked(loadEuroOfficeDocsApi).mockRejectedValueOnce(new EuroOfficeUnavailableError());
    const onUnavailable = vi.fn();
    render(
      <EuroOfficeHost driveId="d1" path="docs/Report.docx" onUnavailable={onUnavailable} />,
    );
    await waitFor(() => expect(onUnavailable).toHaveBeenCalled());
  });

  it("loads DocsAPI from the session's versioned api_url when provided", async () => {
    const versioned = "/eurooffice/9.3.4-2b83ecd58bf52e42f0bf86c14e8b684d/web-apps/apps/api/documents/api.js";
    vi.mocked(createEuroOfficeSession).mockResolvedValue(session({ api_url: versioned }));
    render(<EuroOfficeHost driveId="d1" path="docs/Report.docx" />);
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenCalledWith(versioned);
  });

  it("retries once with a fresh session if a versioned api_url rolled during open", async () => {
    const oldUrl = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const newUrl = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    vi.mocked(createEuroOfficeSession)
      .mockResolvedValueOnce(session({ api_url: oldUrl }))
      .mockResolvedValueOnce(session({ api_url: newUrl }));
    vi.mocked(loadEuroOfficeDocsApi).mockRejectedValueOnce(new EuroOfficeUnavailableError());
    render(<EuroOfficeHost driveId="d1" path="docs/Report.docx" />);
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenNthCalledWith(1, oldUrl);
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenNthCalledWith(2, newUrl);
  });

  it("retries once with a fresh session if a versioned pack rolls during bundle preparation", async () => {
    const oldUrl = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const newUrl = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    vi.mocked(createEuroOfficeSession)
      .mockResolvedValueOnce(session({ api_url: oldUrl }))
      .mockResolvedValueOnce(session({ api_url: newUrl }));
    vi.mocked(ensureOfficeBundle).mockRejectedValueOnce(new EuroOfficeUnavailableError());
    const onUnavailable = vi.fn();
    render(
      <EuroOfficeHost driveId="d1" path="docs/Report.docx" onUnavailable={onUnavailable} />,
    );
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenNthCalledWith(
      1,
      "d1",
      "docs/Report.docx",
      expect.objectContaining({ api_url: oldUrl }),
      driveSource,
    );
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenNthCalledWith(
      2,
      "d1",
      "docs/Report.docx",
      expect.objectContaining({ api_url: newUrl }),
      driveSource,
    );
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenCalledWith(newUrl);
  });

  it("reuses a refreshed session directly even when the server issues a new key", async () => {
    const oldUrl = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const newUrl = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    vi.mocked(createEuroOfficeSession)
      .mockResolvedValueOnce(session({ key: "ro-1", can_write: false, api_url: oldUrl }))
      .mockResolvedValueOnce(session({ key: "ro-2", can_write: false, api_url: newUrl }));
    vi.mocked(loadEuroOfficeDocsApi).mockRejectedValueOnce(new EuroOfficeUnavailableError());
    render(<EuroOfficeHost driveId="d1" path="docs/Report.docx" />);
    await waitFor(() => expect(lastEditor()).toBeTruthy());
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(ensureOfficeBundle)).toHaveBeenNthCalledWith(
      2,
      "d1",
      "docs/Report.docx",
      expect.objectContaining({ key: "ro-2" }),
      driveSource,
    );
    expect(lastEditor().document.key).toBe("ro-2");
  });

  it("retries once when a cached bootstrap opens a stale pack iframe and stops after one retry", async () => {
    const oldUrl = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const newUrl = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    class IframeDocEditor {
      /**
       * @param {string} id
       * @param {any} config
       */
      constructor(id, config) {
        apiMocks.editors.push(config);
        this.iframe = /** @type {HTMLIFrameElement | null} */ (null);
        const node = document.getElementById(id);
        if (node?.parentNode) {
          const iframe = document.createElement("iframe");
          iframe.name = "frameEditor";
          node.parentNode.replaceChild(iframe, node);
          this.iframe = iframe;
        }
      }
      destroyEditor() {
        this.iframe?.remove();
      }
    }
    vi.mocked(loadEuroOfficeDocsApi)
      .mockResolvedValueOnce({ DocEditor: IframeDocEditor })
      .mockResolvedValueOnce({ DocEditor: IframeDocEditor });
    vi.mocked(createEuroOfficeSession)
      .mockResolvedValueOnce(session({ api_url: oldUrl }))
      .mockResolvedValueOnce(session({ api_url: newUrl }));
    vi.mocked(isEuroOfficeApiUrlCurrent)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false);
    const onUnavailable = vi.fn();
    const { container } = render(
      <EuroOfficeHost driveId="d1" path="docs/Report.docx" onUnavailable={onUnavailable} />,
    );

    await waitFor(() => expect(container.querySelector('iframe[name="frameEditor"]')).toBeTruthy());
    const firstFrame = /** @type {HTMLIFrameElement} */ (
      container.querySelector('iframe[name="frameEditor"]')
    );
    act(() => {
      firstFrame.dispatchEvent(new Event("load"));
    });

    await waitFor(() => expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenNthCalledWith(1, oldUrl);
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenNthCalledWith(2, newUrl);

    // If the retried iframe is also stale, fail cleanly instead of looping.
    const secondFrame = /** @type {HTMLIFrameElement} */ (
      container.querySelector('iframe[name="frameEditor"]')
    );
    act(() => {
      secondFrame.dispatchEvent(new Event("load"));
    });
    await waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
    expect(vi.mocked(loadEuroOfficeDocsApi)).toHaveBeenCalledTimes(2);
  });

  it("saves dirty edits before remounting on LoadingFontError (-26)", async () => {
    const order = [];
    vi.mocked(saveEuroOfficeDocument).mockImplementationOnce(async () => {
      order.push("save");
      return { bytes: 10 };
    });
    vi.mocked(createEuroOfficeSession)
      .mockResolvedValueOnce(session({ key: "k1" }))
      .mockImplementationOnce(async () => {
        order.push("remount");
        return session({ key: "k2" });
      });

    const onRegisterSave = vi.fn();
    render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onRegisterSave={onRegisterSave}
      />,
    );
    await waitFor(() => expect(onRegisterSave).toHaveBeenCalledWith(expect.any(Function), expect.any(Object)));

    act(() => {
      lastEditor().events.onDocumentReady();
      lastEditor().events.onDocumentStateChange({ data: true });
      lastEditor().events.onError({ data: { errorCode: -26 } });
    });

    await waitFor(() => expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(2));
    expect(order).toEqual(["save", "remount"]);
  });

  it("keeps the live iframe mounted and protects recovery controls when LoadingFontError save fails", async () => {
    /** @type {((data: any) => void) | null} */
    let onSocketMsg = null;
    vi.mocked(watchEuroOfficeSocket).mockImplementationOnce((_iframe, cb) => {
      onSocketMsg = cb;
      return () => {};
    });
    class IframeDocEditor {
      /**
       * @param {string} id
       * @param {any} config
       */
      constructor(id, config) {
        apiMocks.editors.push(config);
        this.iframe = /** @type {HTMLIFrameElement | null} */ (null);
        const node = document.getElementById(id);
        if (node?.parentNode) {
          const iframe = document.createElement("iframe");
          iframe.name = "frameEditor";
          Object.defineProperty(iframe, "contentWindow", {
            value: {
              Asc: {
                editor: {
                  asc_DownloadAs: () => {},
                  CoAuthoringApi: { _CoAuthoringApi: {} },
                },
              },
            },
          });
          node.parentNode.replaceChild(iframe, node);
          this.iframe = iframe;
        }
      }
      destroyEditor() {
        this.iframe?.remove();
      }
    }
    vi.mocked(loadEuroOfficeDocsApi).mockResolvedValueOnce({ DocEditor: IframeDocEditor });
    vi.mocked(saveEuroOfficeDocument)
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("still offline"))
      .mockResolvedValueOnce({ bytes: 10 });

    const onRegisterSave = vi.fn();
    const onClose = vi.fn();
    const requestClose = vi.fn();
    const { container, getByRole, getByText } = render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onRegisterSave={onRegisterSave}
        onClose={onClose}
        requestClose={requestClose}
      />,
    );
    await waitFor(() => expect(onRegisterSave).toHaveBeenCalledWith(expect.any(Function), expect.any(Object)));
    const mountedIframe = container.querySelector('iframe[name="frameEditor"]');
    expect(mountedIframe).toBeTruthy();

    act(() => {
      lastEditor().events.onDocumentReady();
      lastEditor().events.onDocumentStateChange({ data: true });
      lastEditor().events.onError({ data: { errorCode: -26 } });
    });

    await waitFor(() => expect(getByText(/latest changes may not be saved/i)).toBeTruthy());
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe[name="frameEditor"]')).toBe(mountedIframe);

    // A background socket drop must not remount and destroy pending recovery edits.
    act(() => {
      onSocketMsg?.({ type: "drop" });
    });
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe[name="frameEditor"]')).toBe(mountedIframe);

    // Card Download exports the live document in memory (not the stale file on Luna).
    fireEvent.click(getByRole("button", { name: "Download" }));
    await waitFor(() =>
      expect(vi.mocked(downloadEuroOfficeDocument)).toHaveBeenCalledWith(
        mountedIframe,
        "Report.docx",
        "docx",
        undefined,
      ),
    );

    // Card Close routes through requestClose so FullscreenEditorFrame prompts first.
    fireEvent.click(getByRole("button", { name: "Close" }));
    expect(requestClose).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Save and reopen refuses to discard the iframe if saving still fails.
    fireEvent.click(getByRole("button", { name: "Save and reopen" }));
    await waitFor(() => expect(getByText(/still couldn't save/i)).toBeTruthy());
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe[name="frameEditor"]')).toBe(mountedIframe);

    // Once saving succeeds, Save and reopen remounts cleanly.
    fireEvent.click(getByRole("button", { name: "Save and reopen" }));
    await waitFor(() => expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(2));
  });

  it("enters recovery and notifies onSaveStateChange(true) if a socket drop hits a dirty doc before onError", async () => {
    /** @type {((data: any) => void) | null} */
    let onSocketMsg = null;
    vi.mocked(watchEuroOfficeSocket).mockImplementationOnce((_iframe, cb) => {
      onSocketMsg = cb;
      return () => {};
    });
    let histPos = 1;
    class HistoryIframeDocEditor {
      /**
       * @param {string} id
       * @param {any} config
       */
      constructor(id, config) {
        apiMocks.editors.push(config);
        this.iframe = /** @type {HTMLIFrameElement | null} */ (null);
        const node = document.getElementById(id);
        if (node?.parentNode) {
          const iframe = document.createElement("iframe");
          iframe.name = "frameEditor";
          Object.defineProperty(iframe, "contentWindow", {
            value: {
              Asc: {
                editor: {
                  asc_DownloadAs: () => {},
                  CoAuthoringApi: { _CoAuthoringApi: {} },
                },
              },
              AscCommon: {
                History: {
                  get Index() {
                    return histPos;
                  },
                },
              },
            },
          });
          node.parentNode.replaceChild(iframe, node);
          this.iframe = iframe;
        }
      }
      destroyEditor() {
        this.iframe?.remove();
      }
    }
    vi.mocked(loadEuroOfficeDocsApi).mockResolvedValueOnce({ DocEditor: HistoryIframeDocEditor });
    vi.mocked(saveEuroOfficeDocument).mockRejectedValueOnce(new Error("offline"));

    const onRegisterSave = vi.fn();
    const onSaveStateChange = vi.fn();
    const { container, getByText } = render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onRegisterSave={onRegisterSave}
        onSaveStateChange={onSaveStateChange}
      />,
    );
    await waitFor(() => expect(onRegisterSave).toHaveBeenCalledWith(expect.any(Function), expect.any(Object)));
    const mountedIframe = container.querySelector('iframe[name="frameEditor"]');
    expect(mountedIframe).toBeTruthy();

    act(() => {
      lastEditor().events.onDocumentReady();
    });
    // Advance undo history without emitting onDocumentStateChange, then drop the socket.
    histPos = 2;
    act(() => {
      onSocketMsg?.({ type: "drop" });
    });

    await waitFor(() => expect(getByText(/lost its connection/i)).toBeTruthy());
    expect(onSaveStateChange).toHaveBeenCalledWith(true);
    expect(vi.mocked(createEuroOfficeSession)).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe[name="frameEditor"]')).toBe(mountedIframe);
  });

  it("stays unsaved when an edit lands while a save is uploading", async () => {
    const onSaveStateChange = vi.fn();
    const onRegisterSave = vi.fn();
    render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onSaveStateChange={onSaveStateChange}
        onRegisterSave={onRegisterSave}
      />,
    );
    // The host registers the save thunk plus the recovery options the
    // failure card offers (download the live document).
    await waitFor(() =>
      expect(onRegisterSave).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ download: expect.any(Function) }),
      ),
    );
    const save = onRegisterSave.mock.calls.at(-1)[0];
    const edit = () => lastEditor().events.onDocumentStateChange({ data: true });

    /** @type {() => void} */
    let finishUpload = () => {};
    vi.mocked(saveEuroOfficeDocument).mockImplementationOnce(
      () => new Promise((resolve) => { finishUpload = () => resolve({ bytes: 0 }); }),
    );
    act(edit);
    let saving;
    act(() => { saving = save(); });
    await waitFor(() => expect(vi.mocked(saveEuroOfficeDocument)).toHaveBeenCalled());
    act(edit); // typed after the document was serialized
    onSaveStateChange.mockClear();
    await act(async () => { finishUpload(); await saving; });
    expect(onSaveStateChange).not.toHaveBeenCalledWith(false);
  });

  it("reports saved when nothing changed during the save", async () => {
    const onSaveStateChange = vi.fn();
    const onRegisterSave = vi.fn();
    render(
      <EuroOfficeHost
        driveId="d1"
        path="docs/Report.docx"
        canWrite
        onSaveStateChange={onSaveStateChange}
        onRegisterSave={onRegisterSave}
      />,
    );
    await waitFor(() =>
      expect(onRegisterSave).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ download: expect.any(Function) }),
      ),
    );
    const save = onRegisterSave.mock.calls.at(-1)[0];
    act(() => lastEditor().events.onDocumentStateChange({ data: true }));
    await act(async () => { await save(); });
    expect(onSaveStateChange).toHaveBeenLastCalledWith(false);
  });
});
