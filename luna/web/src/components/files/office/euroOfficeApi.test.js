import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  euroOfficeDocumentType,
  canSaveOfficeExt,
  bundleUrl,
  watchEuroOfficeChanges,
  requestEuroOfficeSaveLock,
  patchEuroOfficeReconnect,
  patchEuroOfficeSaveState,
  watchEuroOfficeFocus,
  restoreEuroOfficeEditing,
  x2tConvert,
  ensureOfficeBundle,
  prefetchEuroOfficeDocsApi,
  loadEuroOfficeDocsApi,
  saveEuroOfficeDocument,
  downloadEuroOfficeDocument,
  downloadEuroOfficeCsv,
  EuroOfficeUnavailableError,
} from "./euroOfficeApi.js";
import { apiFetch, putBinary } from "../../../lib/api.js";
import { listZipEntries, readZipEntry } from "../../../lib/archiveReader.js";
import { buildStoreZip } from "../../../lib/officeStubs.js";

vi.mock("../../../lib/api.js", () => ({
  apiFetch: vi.fn(),
  postForm: vi.fn(),
  postJson: vi.fn(),
  putBinary: vi.fn(),
}));

/** Worker stub that detaches every transferred buffer, like real postMessage. */
class MockWorker {
  static reply = { out: new Uint8Array([7, 7, 7]), media: {} };
  /** Set to a string -> every conversion replies ok:false with it. The
      module-level worker singleton is reused across tests, so the flag
      (not the constructor) carries the failure. */
  static fail = null;
  /** @type {any} */
  static lastMessage = null;
  constructor() {
    this.onmessage = null;
    this.onerror = null;
  }
  postMessage(msg, transfer) {
    MockWorker.lastMessage = msg;
    for (const buf of transfer ?? []) buf.transfer?.();
    queueMicrotask(() => {
      if (MockWorker.fail) {
        this.onmessage?.({ data: { id: msg.id, ok: false, error: MockWorker.fail } });
      } else {
        const { out, media } = MockWorker.reply;
        this.onmessage?.({ data: { id: msg.id, ok: true, out, media } });
      }
    });
  }
  terminate() {}
}

describe("bundleUrl", () => {
  it("escapes each path segment but keeps slashes", () => {
    const session = { bundle_url: "/s/office-bundle/k1/b1" };
    expect(bundleUrl(session, "Editor.bin")).toBe("/s/office-bundle/k1/b1/Editor.bin");
    expect(bundleUrl(session, "media/my image.png")).toBe(
      "/s/office-bundle/k1/b1/media/my%20image.png",
    );
  });
});

describe("canSaveOfficeExt", () => {
  it("allows the x2t round-trip set only", () => {
    expect(canSaveOfficeExt("docx")).toBe(true);
    expect(canSaveOfficeExt(".xlsx")).toBe(true);
    expect(canSaveOfficeExt("PPTX")).toBe(true);
    expect(canSaveOfficeExt("odt")).toBe(true);
    expect(canSaveOfficeExt("rtf")).toBe(true);
    expect(canSaveOfficeExt("xlsb")).toBe(true);
    // View-only: macro formats would lose VBA on save; legacy xls/ppt and
    // flat ODF have no writer in this build.
    expect(canSaveOfficeExt("docm")).toBe(false);
    expect(canSaveOfficeExt("xls")).toBe(false);
    expect(canSaveOfficeExt("ppt")).toBe(false);
    expect(canSaveOfficeExt("fodt")).toBe(false);
    expect(canSaveOfficeExt("pdf")).toBe(false);
    expect(canSaveOfficeExt("")).toBe(false);
  });
});

describe("euroOfficeDocumentType", () => {
  it("maps the verified word/cell/slide formats only", () => {
    // word
    expect(euroOfficeDocumentType("docs/a.docx")).toBe("word");
    expect(euroOfficeDocumentType("a.docm")).toBe("word");
    expect(euroOfficeDocumentType("a.fodt")).toBe("word");
    expect(euroOfficeDocumentType("a.docxf")).toBe("word");
    expect(euroOfficeDocumentType("a.oform")).toBe("word");
    expect(euroOfficeDocumentType("a.rtf")).toBe("word");
    // cell
    expect(euroOfficeDocumentType("a.xlsx")).toBe("cell");
    expect(euroOfficeDocumentType("a.xlsb")).toBe("cell");
    expect(euroOfficeDocumentType("a.ots")).toBe("cell");
    expect(euroOfficeDocumentType("a.xls")).toBe("cell");
    expect(euroOfficeDocumentType("a.xlt")).toBe("cell");
    // slide
    expect(euroOfficeDocumentType("a.pptx")).toBe("slide");
    expect(euroOfficeDocumentType("a.otp")).toBe("slide");
    expect(euroOfficeDocumentType("a.ppt")).toBe("slide");
    expect(euroOfficeDocumentType("a.pps")).toBe("slide");
  });

  it("returns null for formats the bundled x2t can't read", () => {
    // Declared by api.js but not in this wasm build.
    for (const name of [
      "a.doc", "a.txt", "a.fb2", "a.epub", "a.mht", "a.csv", "a.tsv",
      "a.numbers", "a.key", "a.pages", "a.pdf", "a.djvu", "a.xps", "a.oxps",
      "a.vsdx", "a.vssm", "a.gdoc",
    ]) {
      expect(euroOfficeDocumentType(name), name).toBeNull();
    }
  });

  it("is case-insensitive and returns null for non-office formats", () => {
    expect(euroOfficeDocumentType("Brief.DOCX")).toBe("word");
    expect(euroOfficeDocumentType("Scan.PDF")).toBeNull();
    expect(euroOfficeDocumentType("photo.png")).toBeNull();
    expect(euroOfficeDocumentType("pack.zip")).toBeNull();
    expect(euroOfficeDocumentType("noext")).toBeNull();
    expect(euroOfficeDocumentType("")).toBeNull();
  });
});

describe("watchEuroOfficeChanges", () => {
  it("forwards foreign op frames only", () => {
    /** @type {((data: any) => void)[]} */
    const handlers = [];
    const socketio = { on: (_ev, cb) => handlers.push(cb), off: vi.fn() };
    const iframe = {
      contentWindow: {
        Asc: { editor: { CoAuthoringApi: { _CoAuthoringApi: { socketio } } } },
      },
    };
    const cb = vi.fn();
    const unsub = watchEuroOfficeChanges(/** @type {any} */ (iframe), cb);
    expect(handlers).toHaveLength(1);
    const emit = handlers[0];
    emit({ type: "saveChanges", changes: [] });
    emit({ type: "authChanges", changes: [] });
    emit({ type: "lunaSaved" });
    emit({ type: "cursor", messages: [] });
    emit({ type: "releaseLock", locks: [] });
    expect(cb).toHaveBeenCalledTimes(2);
    unsub();
  });
});

describe("requestEuroOfficeSaveLock", () => {
  const makeIframe = (co) => ({
    contentWindow: {
      Asc: { editor: { CoAuthoringApi: { _CoAuthoringApi: co } } },
    },
  });

  it("resolves true on grant, false on deny, and fails open without a socket", async () => {
    /** @type {((data: any) => void)[]} */
    let handlers = [];
    const socketio = { on: (_e, cb) => handlers.push(cb), off: vi.fn() };
    const co = {
      socketio,
      _send: (msg) => {
        expect(msg.type).toBe("lunaSaveLock");
        queueMicrotask(() =>
          handlers.forEach((h) => h({ type: "lunaSaveLock", saveLock: false })),
        );
      },
    };
    await expect(
      requestEuroOfficeSaveLock(/** @type {any} */ (makeIframe(co))),
    ).resolves.toBe(true);

    // Denied election (peer mid-save) -> false, so doSave leaves the doc dirty.
    handlers = [];
    co._send = () =>
      handlers.forEach((h) => h({ type: "lunaSaveLock", saveLock: true }));
    await expect(
      requestEuroOfficeSaveLock(/** @type {any} */ (makeIframe(co))),
    ).resolves.toBe(false);

    // No socket at all — nothing to clash with, save anyway.
    await expect(
      requestEuroOfficeSaveLock(
        /** @type {any} */ (makeIframe({ socketio: null })),
        50,
      ),
    ).resolves.toBe(true);
  });
});

describe("patchEuroOfficeReconnect", () => {
  const makeCo = () => ({
    onDisconnect: vi.fn(),
    _initSocksJs: vi.fn(),
    socketio: { connected: false, disconnect: vi.fn() },
    get_state: () => 0,
    isCloseCoAuthoring: false,
  });
  const makeIframe = (co) => ({
    contentWindow: {
      Asc: { editor: { CoAuthoringApi: { _CoAuthoringApi: co } } },
    },
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rebuilds on uncoded drops and concedes after the retry budget", () => {
    vi.useFakeTimers();
    const co = makeCo();
    const original = co.onDisconnect;
    const iframe = /** @type {any} */ (makeIframe(co));
    patchEuroOfficeReconnect(iframe);

    // Uncoded transport drop -> suppress teardown, start rebuild loop.
    co.onDisconnect();
    expect(original).not.toHaveBeenCalled();
    expect(co.__lunaRebuilding).toBe(true);

    // Failed rebuilds keep arriving as uncoded drops (connect_error with
    // error data routes here with no code) — they must NOT reset the retry
    // budget, or the concede path is unreachable and the editor loops
    // forever instead of remounting.
    for (let i = 0; i < 40 && !co.__lunaConceded; i++) {
      vi.advanceTimersByTime(2_500);
      co.onDisconnect(); // each failed _initSocksJs re-lands here
    }
    expect(co.__lunaConceded).toBe(true);
    expect(original).toHaveBeenCalledTimes(1);
  });

  it("reconnect_failed rebuilds instead of taking the coded-drop teardown", () => {
    vi.useFakeTimers();
    const co = makeCo();
    const original = co.onDisconnect;
    const iframe = /** @type {any} */ (makeIframe(co));
    patchEuroOfficeReconnect(iframe);

    // The manager event isn't in the sdk's refreshable-code set — the stock
    // path parks the editor in view mode for good. We rebuild instead.
    co.onDisconnect("reconnect_failed", 4020);
    expect(original).not.toHaveBeenCalled();
    expect(co.__lunaRebuilding).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(co._initSocksJs).toHaveBeenCalled();
  });

  it("passes coded server drops through to the original handler", () => {
    const co = makeCo();
    const original = co.onDisconnect;
    const iframe = /** @type {any} */ (makeIframe(co));
    patchEuroOfficeReconnect(iframe);
    co.onDisconnect("restore", 4010);
    expect(original).toHaveBeenCalledWith("restore", 4010);
    expect(co.__lunaRebuilding).toBeFalsy();
  });
});

describe("patchEuroOfficeSaveState", () => {
  const makeCo = () => ({
    _state: 2, // Authorized
    _locks: {},
    _lockBuffer: [],
    _lockCallbacks: {},
    _lockCallbacksErrorTimerId: {},
    _send: vi.fn(),
    askSaveChanges: function (callback) {
      // stock: _state = AskSaveChanges + isSaveLock frame
      this._state = 11;
      this._send({ type: "isSaveLock" });
      callback && queueMicrotask(() => callback({ saveLock: false }));
    },
    askLock: function (blocks, callback) {
      // stock: buffers while in a save state, else sends getLock
      if (this._state === 3 || this._state === 11) {
        this._lockBuffer.push({ blocks, callback });
      } else {
        this._send({ type: "getLock", block: blocks });
      }
    },
  });
  const makeIframe = (co) => ({
    contentWindow: {
      AscCommon: { ConnectionState: { Authorized: 2, SaveChanges: 3, AskSaveChanges: 11 } },
      Asc: { editor: { CoAuthoringApi: { _CoAuthoringApi: co } } },
    },
  });

  it("grants save elections locally without the isSaveLock round-trip", async () => {
    const co = makeCo();
    patchEuroOfficeSaveState(/** @type {any} */ (makeIframe(co)));
    const cb = vi.fn();
    co.askSaveChanges(cb);
    // No frame on the wire, no state change — the freeze window is gone.
    expect(co._send).not.toHaveBeenCalled();
    expect(co._state).toBe(2);
    await vi.waitFor(() => expect(cb).toHaveBeenCalledWith({ saveLock: false }));
  });

  it("mirrors the stock error for non-Authorized save requests", async () => {
    const co = makeCo();
    co._state = 0; // disconnected-ish
    patchEuroOfficeSaveState(/** @type {any} */ (makeIframe(co)));
    const cb = vi.fn();
    co.askSaveChanges(cb);
    await vi.waitFor(
      () => expect(cb).toHaveBeenCalledWith({ error: "No connection" }),
      { timeout: 500 },
    );
  });

  it("sends getLock instead of buffering while a save flush is in flight", () => {
    const co = makeCo();
    co._state = 3; // SaveChanges — stock would buffer the lock
    patchEuroOfficeSaveState(/** @type {any} */ (makeIframe(co)));
    co.askLock([{ guid: "g1" }], vi.fn());
    expect(co._lockBuffer).toHaveLength(0);
    expect(co._send).toHaveBeenCalledWith({ type: "getLock", block: [{ guid: "g1" }] });
    // The save transaction's state must be restored afterwards.
    expect(co._state).toBe(3);
  });

  it("still buffers nothing in AskSaveChanges and leaves Authorized alone", () => {
    const co = makeCo();
    patchEuroOfficeSaveState(/** @type {any} */ (makeIframe(co)));
    co._state = 11;
    co.askLock([{ guid: "g2" }], vi.fn());
    expect(co._lockBuffer).toHaveLength(0);
    expect(co._send).toHaveBeenCalled();
    co._state = 2;
    co.askLock([{ guid: "g3" }], vi.fn());
    expect(co._send).toHaveBeenCalledTimes(2);
  });
});

describe("restoreEuroOfficeEditing", () => {
  /**
   * Minimal fake of the iframe world: sdk api + co api + Common utils + a
   * document stub. `overrides` merges onto the window so each test starts
   * from a sane "no wedge" baseline.
   */
  const makeIframe = (overrides = {}) => {
    const sink = { focus: vi.fn() };
    const doc = {
      activeElement: null,
      body: {},
      documentElement: {},
      hasFocus: () => true,
      getElementById: () => sink,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const w = {
      document: doc,
      Asc: {
        c_oAscAsyncActionType: { BlockInteraction: 1 },
        editor: {
          asc_enableKeyEvents: vi.fn(),
          WordControl: { IsFocus: true, TextBoxInput: sink },
          CoAuthoringApi: {
            _CoAuthoringApi: {
              _state: 2,
              _sendBufferedLocks: vi.fn(),
            },
          },
        },
      },
      AscCommon: {
        ConnectionState: { Authorized: 2, SaveChanges: 3, AskSaveChanges: 11 },
      },
      Common: {
        Utils: { ModalWindow: { isVisible: () => false } },
        util: { Shortcuts: { resumeEvents: vi.fn() } },
      },
      DE: {
        getController: () => ({
          stackLongActions: { get: () => undefined },
          loadMask: { isVisible: () => false, hide: vi.fn() },
        }),
      },
      ...overrides,
    };
    return { iframe: { contentWindow: w }, w, sink, doc };
  };

  it("unparks a stalled save state and re-arms key input", () => {
    const { iframe, w } = makeIframe();
    const co = w.Asc.editor.CoAuthoringApi._CoAuthoringApi;
    co._state = 3; // SaveChanges — wedged with buffered locks
    restoreEuroOfficeEditing(/** @type {any} */ (iframe));
    expect(co._state).toBe(2);
    expect(co._sendBufferedLocks).toHaveBeenCalled();
    expect(w.Asc.editor.asc_enableKeyEvents).toHaveBeenCalledWith(true);
  });

  it("refocuses the keyboard sink when the iframe owns DOM focus", () => {
    const { iframe, sink, doc } = makeIframe();
    doc.activeElement = doc.body; // sink lost focus; IsFocus stayed true
    restoreEuroOfficeEditing(/** @type {any} */ (iframe));
    expect(sink.focus).toHaveBeenCalled();
  });

  it("never steals focus when the iframe document isn't focused", () => {
    const { iframe, sink, doc } = makeIframe();
    doc.hasFocus = () => false;
    restoreEuroOfficeEditing(/** @type {any} */ (iframe));
    expect(sink.focus).not.toHaveBeenCalled();
  });

  it("leaves a real modal and a live block action alone", () => {
    const { iframe, w, sink } = makeIframe();
    w.Common.Utils.ModalWindow.isVisible = () => true;
    restoreEuroOfficeEditing(/** @type {any} */ (iframe));
    expect(w.Asc.editor.asc_enableKeyEvents).not.toHaveBeenCalled();
    expect(sink.focus).not.toHaveBeenCalled();

    const withBlock = makeIframe();
    withBlock.w.DE.getController = () => ({
      stackLongActions: { get: () => ({ id: 99 }) }, // BlockInteraction live
      loadMask: { isVisible: () => true, hide: vi.fn() },
    });
    restoreEuroOfficeEditing(/** @type {any} */ (withBlock.iframe));
    expect(withBlock.w.Common.util.Shortcuts.resumeEvents).not.toHaveBeenCalled();
  });

  it("drops a stale loadmask and resumes shortcuts", () => {
    const { iframe, w, doc } = makeIframe();
    const el = { remove: vi.fn() };
    doc.querySelector = () => el; // .asc-loadmask present
    doc.querySelectorAll = () => [el, el];
    restoreEuroOfficeEditing(/** @type {any} */ (iframe));
    expect(el.remove).toHaveBeenCalled();
    expect(w.Common.util.Shortcuts.resumeEvents).toHaveBeenCalled();
  });
});

describe("watchEuroOfficeFocus", () => {
  /**
   * Fake of the iframe world wired for listener capture: the window and
   * document record addEventListener callbacks so a test can fire the
   * frame's "focus" event and the capture-phase press by hand.
   */
  const makeIframe = () => {
    const sink = { focus: vi.fn(), id: "area_id" };
    const winHandlers = {};
    const docHandlers = {};
    const doc = {
      activeElement: null,
      body: { nodeName: "BODY" },
      documentElement: { nodeName: "HTML" },
      focused: false,
      hasFocus() {
        return this.focused;
      },
      getElementById: () => sink,
      addEventListener: (ev, cb, capture) => {
        docHandlers[ev] = { cb, capture };
      },
      removeEventListener: vi.fn(),
    };
    doc.activeElement = doc.body;
    const w = {
      document: doc,
      PointerEvent: function () {},
      addEventListener: (ev, cb) => {
        winHandlers[ev] = cb;
      },
      removeEventListener: vi.fn(),
      focus: vi.fn(() => {
        doc.focused = true;
      }),
      Asc: {
        c_oAscAsyncActionType: { BlockInteraction: 1 },
        editor: {
          asc_enableKeyEvents: vi.fn(),
          WordControl: { IsFocus: true, TextBoxInput: sink },
        },
      },
      AscCommon: {
        ConnectionState: { Authorized: 2, SaveChanges: 3, AskSaveChanges: 11 },
        g_inputContext: { setInterfaceEnableKeyEvents: vi.fn() },
      },
      Common: {
        Utils: { ModalWindow: { isVisible: () => false } },
        util: { Shortcuts: { resumeEvents: vi.fn() } },
      },
    };
    const iframe = { contentWindow: w, contentDocument: doc };
    return { iframe, w, doc, sink, winHandlers, docHandlers };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("the interval refocuses the sink when the frame owns focus but <body> is active", () => {
    vi.useFakeTimers();
    const { iframe, w, doc, sink } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = true;
    vi.advanceTimersByTime(150);
    expect(w.Asc.editor.asc_enableKeyEvents).toHaveBeenCalledWith(true);
    expect(sink.focus).toHaveBeenCalled();
  });

  it("never steals while the frame isn't focused — chrome focus is respected", () => {
    vi.useFakeTimers();
    const { iframe, sink } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    vi.advanceTimersByTime(600);
    expect(sink.focus).not.toHaveBeenCalled();
  });

  it("leaves real inputs, plugin frames, and keyboard elements alone", () => {
    vi.useFakeTimers();
    const { iframe, doc, sink } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = true;
    for (const ae of [
      { nodeName: "INPUT" },
      { nodeName: "TEXTAREA" },
      { nodeName: "IFRAME" },
      { nodeName: "DIV", isContentEditable: true },
      { nodeName: "LI", closest: () => ({}) },
    ]) {
      doc.activeElement = ae;
      vi.advanceTimersByTime(150);
    }
    expect(sink.focus).not.toHaveBeenCalled();
  });

  it("refocuses when the frame window regains focus, without waiting a tick", () => {
    vi.useFakeTimers();
    const { iframe, doc, sink, winHandlers } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = true;
    winHandlers.focus();
    vi.advanceTimersByTime(0);
    expect(sink.focus).toHaveBeenCalled();
  });

  it("a press that starts unfocused pulls the frame in through both paths", () => {
    const { iframe, w, doc, sink, docHandlers } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = false;
    docHandlers.pointerdown.cb({ type: "pointerdown" });
    // window.focus() AND the sink element — engines differ on which honors.
    expect(w.focus).toHaveBeenCalled();
    expect(sink.focus).toHaveBeenCalled();
  });

  it("suspends enforcement while an editor modal is up", () => {
    vi.useFakeTimers();
    const { iframe, w, doc, sink } = makeIframe();
    w.Common.Utils.ModalWindow.isVisible = () => true;
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = true;
    vi.advanceTimersByTime(600);
    expect(sink.focus).not.toHaveBeenCalled();
    expect(w.Asc.editor.asc_enableKeyEvents).not.toHaveBeenCalled();
  });

  it("keeps key events armed when the sink already holds focus", () => {
    vi.useFakeTimers();
    const { iframe, w, doc, sink } = makeIframe();
    watchEuroOfficeFocus(/** @type {any} */ (iframe));
    doc.focused = true;
    doc.activeElement = sink;
    vi.advanceTimersByTime(150);
    expect(w.Asc.editor.asc_enableKeyEvents).toHaveBeenCalledWith(true);
    expect(sink.focus).not.toHaveBeenCalled();
  });

  it("unsubscribes everything and stops the watchdog", () => {
    vi.useFakeTimers();
    const { iframe, w, doc, sink } = makeIframe();
    const unsub = watchEuroOfficeFocus(/** @type {any} */ (iframe));
    unsub();
    doc.focused = true;
    vi.advanceTimersByTime(600);
    expect(sink.focus).not.toHaveBeenCalled();
    expect(w.removeEventListener).toHaveBeenCalledWith("focus", expect.any(Function));
    expect(doc.removeEventListener).toHaveBeenCalledWith(
      "pointerdown",
      expect.any(Function),
      true,
    );
  });
});

describe("x2tConvert", () => {
  afterEach(() => {
    delete globalThis.Worker;
  });

  it("does not detach the caller's input buffer", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.reply = { out: new Uint8Array([7, 7, 7]), media: {} };
    const src = new Uint8Array([1, 2, 3, 4, 5]);
    const res = await x2tConvert("in.docx", "Editor.bin", src);
    expect(res.out).toEqual(new Uint8Array([7, 7, 7]));
    // The worker receives a copy — the caller's buffer must survive for the
    // follow-up bundle PUT. Transferring the caller's buffer emptied it and
    // the Editor.bin PUT landed as 0 bytes, poisoning the whole bundle.
    expect(src.byteLength).toBe(5);
    expect([...src]).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("ensureOfficeBundle", () => {
  const session = /** @type {any} */ ({ key: "k1", file_type: "rtf" });
  const headRes = (len) =>
    new Response(null, {
      status: 200,
      headers: { "Content-Length": String(len) },
    });

  afterEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(putBinary).mockReset();
    MockWorker.fail = null;
    delete globalThis.Worker;
  });

  /**
   * apiFetch mock for the convert path: no stored Editor.bin (bundle HEAD
   * fails), content GET returns bytes, and /eurooffice/* HEAD probes answer
   * per `pack` — "present" (real JS), "missing" (SPA-HTML fallback), or
   * "unreachable" (fetch throws).
   */
  function mockConvertFetch(pack = "present") {
    vi.mocked(apiFetch).mockImplementation(async (url, opts) => {
      const u = String(url);
      if (opts?.method === "HEAD") {
        if (u.startsWith("/eurooffice/")) {
          if (pack === "unreachable") throw new Error("network down");
          return new Response(null, {
            status: 200,
            headers: {
              "Content-Type": pack === "present" ? "text/javascript" : "text/html",
            },
          });
        }
        return new Response(null, { status: 404 });
      }
      return new Response(new Uint8Array([1, 2, 3]));
    });
  }

  it("re-converts when the stored Editor.bin is empty (poisoned bundle)", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.reply = { out: new Uint8Array([9, 9, 9]), media: {} };
    vi.mocked(apiFetch).mockImplementation(async (_url, opts) =>
      opts?.method === "HEAD"
        ? headRes("0")
        : new Response(new Uint8Array([1, 2, 3, 4])),
    );
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).resolves.toEqual({ converted: true });
    // Every bundle PUT must carry a non-empty body — the detached-buffer
    // bug sent byteLength 0 for the input that was reused after conversion.
    const puts = vi.mocked(putBinary).mock.calls;
    expect(puts.length).toBeGreaterThanOrEqual(2);
    for (const [, body] of puts) expect(body.byteLength).toBeGreaterThan(0);
  });

  it("skips conversion when a real Editor.bin exists", async () => {
    vi.mocked(apiFetch).mockResolvedValue(headRes("1234"));
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).resolves.toEqual({ converted: false });
    expect(vi.mocked(putBinary)).not.toHaveBeenCalled();
  });

  it("fails rather than storing an empty Editor.bin", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.reply = { out: new Uint8Array(0), media: {} };
    vi.mocked(apiFetch).mockImplementation(async (_url, opts) =>
      opts?.method === "HEAD"
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array([1, 2, 3])),
    );
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).rejects.toThrow("empty");
    expect(vi.mocked(putBinary)).not.toHaveBeenCalled();
  });

  it("keeps the damaged-file message when the pack is fully present", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.fail = "x2t exit 4";
    mockConvertFetch("present");
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).rejects.toThrow("couldn't convert this file");
    expect(vi.mocked(putBinary)).not.toHaveBeenCalled();
  });

  it("blames a missing converter — not the file — when pack assets are absent", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.fail = "worker failed";
    mockConvertFetch("missing");
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).rejects.toBeInstanceOf(EuroOfficeUnavailableError);
    expect(vi.mocked(putBinary)).not.toHaveBeenCalled();
  });

  it("reports unreachable separately from both pack and file faults", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.fail = "x2t exit 4";
    mockConvertFetch("unreachable");
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).rejects.toThrow("Couldn't reach Luna");
  });

  it("gives every converter HEAD probe the full probe deadline (not array indices)", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.fail = "x2t exit 4";
    vi.mocked(apiFetch).mockImplementation(async (url, opts) => {
      const u = String(url);
      if (opts?.method === "HEAD") {
        if (u.startsWith("/eurooffice/")) {
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 15);
            opts.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new DOMException("aborted", "AbortError"));
            });
          });
          return new Response(null, {
            status: 200,
            headers: { "Content-Type": "text/javascript" },
          });
        }
        return new Response(null, { status: 404 });
      }
      return new Response(new Uint8Array([1, 2, 3]));
    });
    await expect(
      ensureOfficeBundle("d1", "a/Letter.rtf", session),
    ).rejects.toThrow("couldn't convert this file");
  });

  it("respawns the x2t worker at the session's versioned pack URL when api_url changes", async () => {
    /** @type {string[]} */
    const spawned = [];
    let terminated = 0;
    class TrackingWorker extends MockWorker {
      /** @param {string} url */
      constructor(url) {
        super();
        spawned.push(url);
      }
      terminate() {
        terminated += 1;
      }
    }
    const prevWorker = globalThis.Worker;
    globalThis.Worker = /** @type {any} */ (TrackingWorker);
    MockWorker.fail = null;
    MockWorker.reply = { out: new Uint8Array([7, 7, 7]), media: {} };
    try {
      await x2tConvert(
        "in.docx",
        "Editor.bin",
        new Uint8Array([1, 2]),
        "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js",
      );
      await x2tConvert(
        "in.docx",
        "Editor.bin",
        new Uint8Array([1, 2]),
        "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js",
      );
      expect(spawned).toEqual([
        "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/x2t/office-x2t-worker.js",
        "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/x2t/office-x2t-worker.js",
      ]);
      expect(terminated).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.Worker = prevWorker;
    }
  });
});

describe("downloadEuroOfficeCsv", () => {
  it("converts through xlsx then csv and downloads the result", async () => {
    const messages = [];
    let instance = null;
    class CsvWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        this.messages = [];
        instance = this;
      }
      postMessage(msg, transfer) {
        this.messages.push(msg);
        messages.push(msg);
        for (const buf of transfer ?? []) buf.transfer?.();
        queueMicrotask(() => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, out: new Uint8Array([4, 5]), media: {} },
          });
        });
      }
      terminate() {}
    }
    const prevWorker = globalThis.Worker;
    globalThis.Worker = /** @type {any} */ (CsvWorker);
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:csv");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let clicked = null;
    /** @this {HTMLAnchorElement} */
    function recordAnchorClick() {
      clicked = { download: this.download, href: this.href };
    }
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(recordAnchorClick);
    try {
      const iframe = /** @type {any} */ ({
        contentWindow: {
          Asc: {
            editor: { asc_nativeGetFile: () => new Uint8Array([1, 2, 3]) },
          },
        },
      });
      const apiUrl =
        "/eurooffice/9.3.4-cccccccccccccccccccccccccccccccc/web-apps/apps/api/documents/api.js";
      await downloadEuroOfficeCsv(iframe, "Budget.xlsx", apiUrl);
      expect(instance?.messages.map((m) => [m.inName, m.outName])).toEqual([
        ["Editor.bin", "export.xlsx"],
        ["export.xlsx", "export.csv"],
      ]);
      expect(messages).toHaveLength(2);
      expect(clicked).toEqual({ download: "Budget.csv", href: "blob:csv" });
      const blob = /** @type {Blob} */ (createSpy.mock.calls[0][0]);
      expect(blob.type).toBe("text/csv;charset=utf-8");
      expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([4, 5]);
    } finally {
      globalThis.Worker = prevWorker;
      clickSpy.mockRestore();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});

describe("downloadEuroOfficeDocument template content types", () => {
  it("rewrites the main part content type for template exports", async () => {
    const sourceZip = await buildStoreZip([
      [
        "[Content_Types].xml",
        '<?xml version="1.0"?><Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ],
      ["word/document.xml", "<w:document/>"],
    ]).arrayBuffer();
    const prevWorker = globalThis.Worker;
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.reply = { out: new Uint8Array(sourceZip), media: {} };
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dotx");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    try {
      const iframe = /** @type {any} */ ({
        contentWindow: {
          Asc: {
            editor: { asc_nativeGetFile: () => new Uint8Array([1, 2, 3]) },
          },
        },
      });
      await downloadEuroOfficeDocument(
        iframe,
        "Report.docx",
        "dotx",
        "/eurooffice/9.3.4-dddddddddddddddddddddddddddddddd/web-apps/apps/api/documents/api.js",
      );
      const blob = /** @type {Blob} */ (createSpy.mock.calls[0][0]);
      const buf = await blob.arrayBuffer();
      const entries = listZipEntries(buf);
      expect(entries.map((entry) => entry.name)).toContain("[Content_Types].xml");
      const types = entries.find((entry) => entry.name === "[Content_Types].xml");
      const xml = new TextDecoder().decode(await readZipEntry(buf, types));
      expect(xml).toContain(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
      );
      const doc = entries.find((entry) => entry.name === "word/document.xml");
      expect(new TextDecoder().decode(await readZipEntry(buf, doc))).toBe(
        "<w:document/>",
      );
    } finally {
      globalThis.Worker = prevWorker;
      MockWorker.reply = { out: new Uint8Array([7, 7, 7]), media: {} };
      clickSpy.mockRestore();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });
});

describe("saveEuroOfficeDocument source roundtrip", () => {
  const session = /** @type {any} */ ({
    key: "k1",
    file_type: "docx",
    bundle_url: "/s/office-bundle/k1",
    token: "jwt-1",
  });
  const iframe = /** @type {any} */ ({
    contentWindow: {
      Asc: { editor: { asc_nativeGetFile: () => new Uint8Array([1, 2, 3]) } },
    },
  });

  afterEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(putBinary).mockReset();
    MockWorker.fail = null;
    MockWorker.reply = { out: new Uint8Array([7, 7, 7]), media: {} };
    MockWorker.lastMessage = null;
    delete globalThis.Worker;
  });

  it("carries bundle media into the converter when saving", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    const image = new Uint8Array([9, 8, 7]);
    const mediaIframe = /** @type {any} */ ({
      contentWindow: {
        Asc: { editor: { asc_nativeGetFile: () => new Uint8Array([1, 2, 3]) } },
        AscCommon: {
          g_oDocumentUrls: {
            getUrls: () => ({
              "Editor.bin": "/s/office-bundle/k1/Editor.bin",
              "media/pasted.png": "/s/office-bundle/k1/media/pasted.png",
            }),
          },
        },
      },
    });
    vi.mocked(apiFetch).mockResolvedValueOnce(
      new Response(image, { status: 200, headers: { "content-type": "image/png" } }),
    );
    const saveFile = vi.fn(async () => {});

    await saveEuroOfficeDocument(
      mediaIframe,
      "d1",
      session,
      "Report.docx",
      "docs",
      7,
      /** @type {any} */ ({ saveFile }),
    );

    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      "/s/office-bundle/k1/media/pasted.png",
      expect.objectContaining({ headers: { "X-Office-Token": "jwt-1" } }),
    );
    expect(MockWorker.lastMessage?.media).toEqual({ "pasted.png": image });
  });

  it("writes the file through the given source and refreshes the scoped bundle", async () => {
    globalThis.Worker = /** @type {any} */ (MockWorker);
    MockWorker.reply = { out: new Uint8Array([5, 5]), media: { "image1.png": new Uint8Array([9]) } };
    const saveFile = vi.fn(async () => {});
    const source = /** @type {any} */ ({ saveFile });

    await expect(
      saveEuroOfficeDocument(iframe, "d1", session, "Report.docx", "docs", 7, source),
    ).resolves.toEqual({ bytes: 2 });

    expect(saveFile).toHaveBeenCalledWith(
      "d1",
      "docs/Report.docx",
      "Report.docx",
      expect.any(Blob),
    );
    const puts = vi.mocked(putBinary).mock.calls;
    // media + origin + Editor.bin all land on the session's scoped base with
    // the office token header — never the cookie-only member route.
    expect(puts).toHaveLength(3);
    for (const [url, , opts] of puts) {
      expect(String(url)).toMatch(/^\/s\/office-bundle\/k1\//);
      expect(opts?.headers?.["X-Office-Token"]).toBe("jwt-1");
    }
    expect(String(puts[puts.length - 1][0])).toContain("Editor.bin?coverage=7");
  });

  it("falls back to the unversioned x2t worker on save and download if the session's pack rolled", async () => {
    const staleUrl =
      "/eurooffice/9.3.4-deadbeefdeadbeefdeadbeefdeadbeef/web-apps/apps/api/documents/api.js";
    /** @type {string[]} */
    const spawned = [];
    class PackRollWorker {
      /** @param {string} url */
      constructor(url) {
        this.url = url;
        this.onmessage = null;
        this.onerror = null;
        spawned.push(url);
      }
      postMessage(msg, transfer) {
        for (const buf of transfer ?? []) buf.transfer?.();
        queueMicrotask(() => {
          if (this.url.includes("deadbeef")) {
            this.onerror?.({ message: "404" });
          } else {
            this.onmessage?.({
              data: { id: msg.id, ok: true, out: new Uint8Array([4, 2]), media: {} },
            });
          }
        });
      }
      terminate() {}
    }
    globalThis.Worker = /** @type {any} */ (PackRollWorker);
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 404 }));
    const saveFile = vi.fn(async () => {});
    const source = /** @type {any} */ ({ saveFile });

    await expect(
      saveEuroOfficeDocument(
        iframe,
        "d1",
        { ...session, api_url: staleUrl },
        "Report.docx",
        "docs",
        1,
        source,
      ),
    ).resolves.toEqual({ bytes: 2 });
    expect(spawned).toEqual([
      "/eurooffice/9.3.4-deadbeefdeadbeefdeadbeefdeadbeef/x2t/office-x2t-worker.js",
      "/eurooffice/x2t/office-x2t-worker.js",
    ]);

    // Subsequent download for the same stale session reuses the unversioned
    // worker directly without thrashing back to the retired URL.
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    try {
      await downloadEuroOfficeDocument(iframe, "Report.docx", "docx", staleUrl);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(spawned).toHaveLength(2);
    } finally {
      clickSpy.mockRestore();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("terminates an in-flight worker on abort so recovery conversions proceed immediately", async () => {
    let terminated = 0;
    let spawnedCount = 0;
    /** @type {(() => void) | null} */
    let startedFirst = null;
    /** @type {(() => void) | null} */
    let startedSecond = null;
    /** @type {(() => void) | null} */
    let finishSecond = null;
    /** @type {any} */
    let firstWorker = null;
    class HangingThenWorkingWorker {
      constructor() {
        this.instance = ++spawnedCount;
        this.onmessage = null;
        this.onerror = null;
        if (this.instance === 1) firstWorker = this;
      }
      postMessage(msg, transfer) {
        for (const buf of transfer ?? []) buf.transfer?.();
        if (this.instance === 1) {
          startedFirst?.();
          // Intentionally never replies — simulates a hung conversion.
          return;
        }
        finishSecond = () => {
          this.onmessage?.({
            data: { id: msg.id, ok: true, out: new Uint8Array([9, 8]), media: {} },
          });
        };
        startedSecond?.();
      }
      terminate() {
        terminated += 1;
      }
    }
    globalThis.Worker = /** @type {any} */ (HangingThenWorkingWorker);
    const saveFile = vi.fn(async () => {});
    const source = /** @type {any} */ ({ saveFile });
    const ctrl = new AbortController();
    const slowUrl =
      "/eurooffice/9.3.4-11111111111111111111111111111111/web-apps/apps/api/documents/api.js";
    const firstDispatched = new Promise((r) => {
      startedFirst = () => r(undefined);
    });
    const secondDispatched = new Promise((r) => {
      startedSecond = () => r(undefined);
    });

    const savePromise = saveEuroOfficeDocument(
      iframe,
      "d1",
      { ...session, api_url: slowUrl },
      "Report.docx",
      "docs",
      1,
      source,
      ctrl.signal,
    );
    await firstDispatched;
    const staleOnError = firstWorker.onerror;
    ctrl.abort();
    await expect(savePromise).rejects.toThrow("Saving took too long");
    expect(terminated).toBe(1);
    expect(firstWorker.onerror).toBeNull();
    expect(saveFile).not.toHaveBeenCalled();
    expect(vi.mocked(putBinary)).not.toHaveBeenCalled();

    // Immediately after abort, a queued recovery conversion spawns a fresh
    // worker; even a late error callback captured from the terminated worker
    // firing while the replacement conversion is in flight must not cancel or
    // terminate its replacement.
    const nextConvPromise = x2tConvert(
      "Editor.bin",
      "download.docx",
      new Uint8Array([1, 2]),
      slowUrl,
    );
    await secondDispatched;
    staleOnError?.({ message: "late boot error" });
    finishSecond?.();
    const nextConv = await nextConvPromise;
    expect(nextConv.out).toEqual(new Uint8Array([9, 8]));
    expect(spawnedCount).toBe(2);
    expect(terminated).toBe(1);

    // A queued conversion whose signal is already aborted skips posting work
    // to the worker altogether, and an active save forwards its signal to
    // source.saveFile.
    const postSpy = vi.fn();
    class SpyWorker extends MockWorker {
      postMessage(msg, transfer) {
        postSpy(msg);
        super.postMessage(msg, transfer);
      }
    }
    globalThis.Worker = /** @type {any} */ (SpyWorker);
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      x2tConvert(
        "Editor.bin",
        "out.docx",
        new Uint8Array([1, 2]),
        "/eurooffice/9.3.4-22222222222222222222222222222222/web-apps/apps/api/documents/api.js",
        alreadyAborted.signal,
      ),
    ).rejects.toThrow("Conversion aborted");
    expect(postSpy).not.toHaveBeenCalled();

    const liveCtrl = new AbortController();
    await saveEuroOfficeDocument(
      iframe,
      "d1",
      {
        ...session,
        api_url:
          "/eurooffice/9.3.4-22222222222222222222222222222222/web-apps/apps/api/documents/api.js",
      },
      "Report.docx",
      "docs",
      2,
      source,
      liveCtrl.signal,
    );
    expect(saveFile).toHaveBeenCalledWith(
      "d1",
      "docs/Report.docx",
      "Report.docx",
      expect.any(Blob),
      { signal: liveCtrl.signal },
    );
  });
});

describe("editor modified-flag helpers", () => {
  it("resetEuroOfficeModified clears the word/slide flag and the spreadsheet history marker", async () => {
    const { resetEuroOfficeModified, getEuroOfficeHistoryIndex } = await import("./euroOfficeApi.js");
    const SetDocumentModified = vi.fn();
    const Reset_SavedIndex = vi.fn();
    const iframe = /** @type {any} */ ({
      contentWindow: {
        Asc: { editor: { SetDocumentModified, asc_isDocumentModified: () => true } },
        AscCommon: { History: { Reset_SavedIndex, Index: 7 } },
      },
    });
    resetEuroOfficeModified(iframe);
    expect(SetDocumentModified).toHaveBeenCalledWith(false);
    expect(Reset_SavedIndex).toHaveBeenCalled();
    expect(getEuroOfficeHistoryIndex(iframe)).toBe(7);
    expect(getEuroOfficeHistoryIndex(null)).toBeNull();
    expect(() => resetEuroOfficeModified(null)).not.toThrow();
  });
});

describe("loadEuroOfficeDocsApi", () => {
  // jsdom under Vitest does not run a script element inserted from the DOM.
  // A browser runs an inline script synchronously as it is inserted and
  // never fires `load` for it, so run the body here and fire nothing: the
  // loader must resolve from the execution alone.
  /** @type {() => void} */
  let restoreScriptRunner = () => {};

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    const append = document.head.appendChild.bind(document.head);
    const spy = vi.spyOn(document.head, "appendChild").mockImplementation((node) => {
      const out = append(node);
      if (node instanceof HTMLScriptElement && node.textContent && !node.src) {
        (/** @type {any} */ (window)).eval(node.textContent);
      }
      return out;
    });
    restoreScriptRunner = () => spy.mockRestore();
  });

  afterEach(() => {
    restoreScriptRunner();
    vi.mocked(apiFetch).mockReset();
    document.querySelectorAll('script[data-luna-eurooffice="1"]').forEach((el) => el.remove());
    delete (/** @type {any} */ (window)).DocsAPI;
    delete (/** @type {any} */ (window)).__lunaTestObserved;
  });

  /** @param {string} body */
  function jsRes(body) {
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/javascript" },
    });
  }

  it("opens from the inline execution alone, which never fires load", async () => {
    const { loadEuroOfficeDocsApi } = await import("./euroOfficeApi.js");
    const src =
      "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    vi.mocked(apiFetch).mockResolvedValueOnce(
      jsRes(`window.DocsAPI = { version: "inline", DocEditor: function() {} };`),
    );

    const api = await loadEuroOfficeDocsApi(src, 1000);

    expect(api.version).toBe("inline");
    expect(document.querySelector('script[data-luna-eurooffice="1"]')?.getAttribute("src")).toBe(src);
  });

  it("reports an unusable pack when the body leaves DocsAPI undefined", async () => {
    const { loadEuroOfficeDocsApi } = await import("./euroOfficeApi.js");
    vi.mocked(apiFetch).mockResolvedValueOnce(jsRes(`window.__notDocsApi = true;`));

    await expect(
      loadEuroOfficeDocsApi(
        "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js",
        1000,
      ),
    ).rejects.toBeInstanceOf(EuroOfficeUnavailableError);
    expect(document.querySelector('script[data-luna-eurooffice="1"]')).toBeNull();
  });

  it("serializes overlapping loads across version changes so the newer script wins", async () => {
    const { loadEuroOfficeDocsApi } = await import("./euroOfficeApi.js");
    const urlA = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const urlB = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    /** @type {(res: Response) => void} */
    let resolveA = () => {};
    /** @type {(res: Response) => void} */
    let resolveB = () => {};
    vi.mocked(apiFetch)
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }));

    const pA = loadEuroOfficeDocsApi(urlA);
    const pB = loadEuroOfficeDocsApi(urlB);

    // Only version A's fetch has started while A is in flight.
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1);
    resolveA(jsRes(`window.DocsAPI = { version: "A", DocEditor: function A() {} };`));
    const apiA = await pA;
    expect(apiA.version).toBe("A");
    expect(document.querySelector('script[data-luna-eurooffice="1"]')?.getAttribute("src")).toBe(urlA);

    await vi.waitFor(() => expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2));
    resolveB(jsRes(`window.DocsAPI = { version: "B", DocEditor: function B() {} };`));
    const apiB = await pB;
    expect(apiB.version).toBe("B");
    expect((/** @type {any} */ (window)).DocsAPI.version).toBe("B");
    expect(document.querySelector('script[data-luna-eurooffice="1"]')?.getAttribute("src")).toBe(urlB);
  });

  it("keeps the script tag matching DocsAPI across construction under withEuroOfficeDocsApiLock", async () => {
    const { loadEuroOfficeDocsApi, withEuroOfficeDocsApiLock } = await import("./euroOfficeApi.js");
    const urlA = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const urlB = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    (/** @type {any} */ (window)).__lunaTestObserved = [];
    /** @type {(res: Response) => void} */
    let resolveA = () => {};
    /** @type {(res: Response) => void} */
    let resolveB = () => {};
    vi.mocked(apiFetch)
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveB = r; }));

    const pA = withEuroOfficeDocsApiLock(async () => {
      const api = await loadEuroOfficeDocsApi(urlA);
      new api.DocEditor();
    });
    const pB = withEuroOfficeDocsApiLock(async () => {
      const api = await loadEuroOfficeDocsApi(urlB);
      new api.DocEditor();
    });

    await vi.waitFor(() => expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1));
    resolveA(
      jsRes(`window.DocsAPI = { DocEditor: function() {
        var s = document.querySelector('script[data-luna-eurooffice="1"]');
        window.__lunaTestObserved.push("A:" + (s && s.getAttribute("src")));
      }};`),
    );
    await pA;

    await vi.waitFor(() => expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(2));
    resolveB(
      jsRes(`window.DocsAPI = { DocEditor: function() {
        var s = document.querySelector('script[data-luna-eurooffice="1"]');
        window.__lunaTestObserved.push("B:" + (s && s.getAttribute("src")));
      }};`),
    );
    await pB;

    expect((/** @type {any} */ (window)).__lunaTestObserved).toEqual([`A:${urlA}`, `B:${urlB}`]);
  });

  it("treats transient 503 responses as reachable rather than a missing pack", async () => {
    const { isEuroOfficeApiUrlCurrent } = await import("./euroOfficeApi.js");
    vi.mocked(apiFetch).mockResolvedValueOnce(
      new Response("", { status: 503, headers: { "content-type": "text/plain" } }),
    );
    await expect(
      isEuroOfficeApiUrlCurrent(
        "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js",
      ),
    ).resolves.toBe(true);
  });

  it("reuses a prefetched DocsAPI body without fetching it again", async () => {
    const src =
      "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    vi.mocked(apiFetch).mockResolvedValueOnce(
      jsRes(`window.DocsAPI = { version: "prefetched", DocEditor: function() {} };`),
    );

    prefetchEuroOfficeDocsApi(src);
    const api = await loadEuroOfficeDocsApi(src, 1000);

    expect(api.version).toBe("prefetched");
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1);
  });

  it("aborts a stalled bootstrap before execution, preserves timeout, and releases the lock", async () => {
    const { loadEuroOfficeDocsApi } = await import("./euroOfficeApi.js");
    const urlA = "/eurooffice/9.3.4-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/web-apps/apps/api/documents/api.js";
    const urlB = "/eurooffice/9.3.4-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/web-apps/apps/api/documents/api.js";
    let aborted = false;
    vi.mocked(apiFetch)
      .mockImplementationOnce(
        (_u, opts) =>
          new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      )
      .mockResolvedValueOnce(jsRes(`window.DocsAPI = { version: "B", DocEditor: function B() {} };`));

    const err = await loadEuroOfficeDocsApi(urlA, 20).catch((e) => e);
    expect(aborted).toBe(true);
    expect(err).not.toBeInstanceOf(EuroOfficeUnavailableError);
    expect(String(err?.message)).toMatch(/took too long/i);

    // Next load proceeds cleanly without the aborted version A ever executing.
    const apiB = await loadEuroOfficeDocsApi(urlB, 1000);
    expect(apiB.version).toBe("B");
    expect((/** @type {any} */ (window)).DocsAPI.version).toBe("B");
    expect(document.querySelector('script[data-luna-eurooffice="1"]')?.getAttribute("src")).toBe(urlB);
  });
});
