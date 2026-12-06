/**
 * Yjs document sync over Luna's collab hub (`/api/v1/collab/ws`).
 *
 * The hub is an authenticated opaque relay — it knows rooms, peers, and
 * presence, but never looks inside payloads. We ride three frame kinds:
 *
 *   op        {k:"u",  d:b64}   Yjs document update (write peers only;
 *                               lands in the room's catchup backlog)
 *   presence  {k:"s1", d:b64}   sync request — our state vector
 *   presence  {k:"s2", d:b64}   sync reply — updates the peer is missing
 *   presence  {k:"a",  d:b64}   awareness update (remote cursors/names)
 *
 * Read-only peers cannot send `op` frames, which is why the whole sync
 * handshake lives on `presence` — a viewer can still fetch the document.
 *
 * Seeding: the file on the drive is the source of truth. The first peer in
 * a room (welcome.peers lists only itself) seeds the shared doc from the
 * fetched content via {@link CollabDocSync#adoptContent}. Later joiners see
 * peers in their welcome, send `s1`, and receive the live document — which
 * may already hold unsaved edits — instead of touching the file bytes.
 */

import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import { CollabSocket } from "./office/collabSocket.js";

/** How long a joiner with peers waits for a sync reply before seeding the
 * file content anyway (covers peers that joined but never synced). */
const SEED_FALLBACK_MS = 4000;
/** Re-send the sync request once if no reply has arrived yet. */
const SYNC_RETRY_MS = 1500;

/** @param {Uint8Array} bytes */
function toB64(bytes) {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** @param {string} b64 */
function fromB64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * How the shared Y.Doc becomes the file on the drive. Text files use a
 * Y.Text named "file". Forms pass their own adapter so questions live in a
 * Y.Map and two editors don't fight over one JSON string.
 *
 * @typedef {object} DocAdapter
 * @property {(ydoc: Y.Doc) => boolean} isEmpty
 * @property {(ydoc: Y.Doc, content: string) => void} seed
 * @property {(ydoc: Y.Doc) => string} serialize
 * @property {(ydoc: Y.Doc, seed: string) => boolean} matchesSeed
 * @property {(ydoc: Y.Doc) => void} clear
 * @property {boolean} [seedBesidePeers] Allow the late fallback seed while
 *   other peers are in the room. Forms set this false: their question list is
 *   one whole Y.Array key, so a fallback seed can replace another editor's.
 */

/**
 * One peer in the room, as the hub reports it (`welcome.peers`,
 * `peer_join.peer`). `color` is the presence dot's background.
 * @typedef {object} PeerInfo
 * @property {number} peer_id
 * @property {string} username
 * @property {string} [color]
 */

/**
 * One frame from the hub (`ServerEvent` in lunad's collab module). Every
 * field is optional because the kind is carried in `type`; the handler
 * narrows on it.
 * @typedef {object} CollabFrame
 * @property {string} [type]
 * @property {number} [peer_id]
 * @property {PeerInfo} [peer]
 * @property {PeerInfo[]} [peers]
 * @property {CollabFrame[]} [catchup]
 * @property {{ k?: string, d?: string }} [cursor]
 * @property {{ k?: string, d?: string }} [payload]
 * @property {number} [count]
 */

/**
 * The slice of CollabSocket this provider needs — structurally satisfied by
 * CollabSocket and by test fakes.
 * @typedef {object} CollabSocketLike
 * @property {((msg: CollabFrame) => void) | null} onMessage
 * @property {((status: string) => void) | null} onStatus
 * @property {boolean} _closed
 * @property {() => void} connect
 * @property {() => void} close
 * @property {(payload: object) => void} sendOp
 * @property {(cursor: object) => void} sendPresence
 * @property {(size: number) => void} sendSaved
 */

export class CollabDocSync {
  /**
   * @param {{
   *   driveId: string,
   *   path: string,
   *   onPeers?: (peers: PeerInfo[]) => void,
   *   onStatus?: (status: string) => void,
   *   onPeerSaved?: (peerId: number) => void,
   *   onFormResponse?: (msg: { count?: number }) => void,
   *   socket?: CollabSocketLike | (() => CollabSocketLike),
   *   solo?: boolean,
   *   adapter?: DocAdapter,
   * }} opts `socket` is injectable for tests — an instance or a factory.
   * `solo` skips the hub entirely (link guests have no session): the doc
   * seeds straight from the file and never syncs peers. `adapter` defaults
   * to the text-file Y.Text.
   */
  constructor({
    driveId,
    path,
    onPeers,
    onStatus,
    onPeerSaved,
    onFormResponse,
    socket,
    solo = false,
    adapter = null,
  }) {
    this.ydoc = new Y.Doc();
    this.ytext = this.ydoc.getText("file");
    this.awareness = new Awareness(this.ydoc);
    /** @type {Map<number, PeerInfo>} peer_id -> PeerInfo */
    this.peers = new Map();
    this.peerId = null;
    this._onPeers = onPeers;
    this._onStatus = onStatus;
    this._onPeerSaved = onPeerSaved;
    this._onFormResponse = onFormResponse;
    this._adapter = adapter || {
      isEmpty: (ydoc) => ydoc.getText("file").length === 0,
      seed: (ydoc, content) => {
        const text = ydoc.getText("file");
        if (text.length === 0 && content.length > 0) text.insert(0, content);
      },
      serialize: (ydoc) => ydoc.getText("file").toString(),
      matchesSeed: (ydoc, seed) => ydoc.getText("file").toString() === seed,
      clear: (ydoc) => {
        const text = ydoc.getText("file");
        if (text.length) text.delete(0, text.length);
      },
      seedBesidePeers: true,
    };
    this._synced = false;
    this._pendingContent = null;
    this._destroyed = false;
    this._welcomed = false;
    // Solo sessions seed immediately — adoptContent alone unlocks the doc.
    this._offline = solo;
    this._seeded = false;
    this._seedContent = null;
    this._seedTimer = null;
    this._retryTimer = null;
    this._seedFallbackElapsed = false;
    /** @type {Set<(ready: boolean) => void>} */
    this._hydrationWaiters = new Set();
    this._driveId = driveId;
    this._path = path;
    this._socketFactory = socket
      ? typeof socket === "function"
        ? socket
        : () => socket
      : () => new CollabSocket(driveId, path);
    /** @type {CollabSocketLike | null} */
    this.socket = null;
    /** Resolves once the welcome handshake has been handled. */
    this.ready = new Promise((resolve) => {
      this._readyResolve = resolve;
    });

    this._transactionDepth = 0;
    /** @type {string|null} */
    this._serialized = null;
    this.ydoc.on("beforeTransaction", () => { this._transactionDepth += 1; });
    this.ydoc.on("afterTransaction", () => {
      this._transactionDepth -= 1;
      this._serialized = null;
    });

    this.ydoc.on("update", (update, origin) => {
      this._notifyHydrated();
      if (origin === "remote" || this._destroyed) return;
      this.socket?.sendOp({ k: "u", d: toB64(update) });
    });

    this.awareness.on("update", ({ added, updated, removed }, origin) => {
      if (origin === "remote" || this._destroyed) return;
      const ids = [...added, ...updated, ...removed];
      if (!ids.length) return;
      this._sendPresence({ k: "a", d: toB64(encodeAwarenessUpdate(this.awareness, ids)) });
    });
  }

  /** Open (or re-open after close) the room socket and wire handlers. */
  connect() {
    if (this._destroyed) return;
    if (this._offline && !this.socket) {
      // Solo: no hub. Report open so the editor doesn't show "Connecting…".
      this._onStatus?.("open");
      return;
    }
    if (this.socket && !this.socket._closed) return;
    const sock = this._socketFactory();
    this.socket = sock;
    sock.onMessage = (msg) => {
      if (sock === this.socket) this._onMessage(msg);
    };
    sock.onStatus = (status) => {
      // Ignore events from a stale socket — disconnect() closes the old one
      // and its `close` event lands asynchronously, which would otherwise
      // override the live socket's "open" and falsely report Offline.
      if (sock !== this.socket) return;
      if ((status === "closed" || status === "error") && !this._welcomed) {
        // The hub is unreachable — let the editor work offline and seed
        // from the file instead of sitting on an empty document.
        this._offline = true;
        this._maybeSeed();
      }
      // A drop while retries remain is a reconnect in progress, not
      // offline — the socket re-opens on its own backoff timer.
      const attempts = /** @type {any} */ (sock)._attempts ?? 0;
      const willRetry =
        !sock._closed &&
        attempts < CollabSocket.MAX_RECONNECT_ATTEMPTS;
      const display =
        (status === "closed" || status === "error") && willRetry
          ? "reconnecting"
          : status;
      this._onStatus?.(display);
    };
    sock.connect();
  }

  /** Drop the socket but keep the document — reconnect picks up via s1. */
  disconnect() {
    this._clearSyncTimers();
    this.socket?.close();
    this.socket = null;
    this._welcomed = false;
    this._seedFallbackElapsed = false;
  }

  /**
   * Hand the freshly fetched file bytes to the session. Seeds the shared
   * document when we are (or became) the room's authority; ignored when
   * peers already supplied a synced document.
   * @param {string} content
   */
  adoptContent(content) {
    if (this._synced || this._seeded || this._destroyed) return;
    this._pendingContent = content;
    this._maybeSeed();
  }

  /**
   * Peers besides ourselves, for the "editing with …" strip.
   * @returns {PeerInfo[]}
   */
  otherPeers() {
    return [...this.peers.values()].filter((p) => p.peer_id !== this.peerId);
  }

  /** Serialize the shared document — what save writes back to the drive. */
  serialize() {
    if (this._transactionDepth) return this._adapter.serialize(this.ydoc);
    return this._serialized ??= this._adapter.serialize(this.ydoc);
  }

  /**
   * True once the shared doc reflects reality — seeded from the file,
   * synced from a peer, or the user has typed into it. Before this the doc
   * is empty by timing, not by fact, so dirty checks must wait for it.
   */
  get hydrated() {
    return this._seeded || this._synced || !this._adapter.isEmpty(this.ydoc);
  }

  /** Wait for hydration without polling. A caller can leave or time out. */
  waitForHydration(/** @type {number} */ timeoutMs, /** @type {AbortSignal} */ signal) {
    if (this._destroyed || signal.aborted) return Promise.resolve(false);
    if (this.hydrated) return Promise.resolve(true);
    return new Promise((resolve) => {
      const abort = () => finish(false);
      const finish = (/** @type {boolean} */ ready) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this._hydrationWaiters.delete(finish);
        resolve(ready);
      };
      const timer = setTimeout(abort, timeoutMs);
      this._hydrationWaiters.add(finish);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  _notifyHydrated() {
    if (!this._hydrationWaiters.size || !this.hydrated) return;
    for (const finish of this._hydrationWaiters) finish(true);
  }

  _clearSyncTimers() {
    clearTimeout(this._seedTimer);
    clearTimeout(this._retryTimer);
    this._seedTimer = null;
    this._retryTimer = null;
  }

  /** Tell the room we persisted the file (peers show a "saved" beat). */
  notifySaved(size) {
    this.socket?.sendSaved(size);
  }

  destroy() {
    this._destroyed = true;
    this._clearSyncTimers();
    for (const finish of this._hydrationWaiters) finish(false);
    this.socket?.close();
    this.awareness.destroy();
    this.ydoc.destroy();
  }

  // ── wire protocol ────────────────────────────────────────────────────

  _sendPresence(payload) {
    this.socket?.sendPresence(payload);
  }

  _sendSyncRequest() {
    this._sendPresence({ k: "s1", d: toB64(Y.encodeStateVector(this.ydoc)) });
  }

  _onMessage(msg) {
    if (this._destroyed || !msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "welcome":
        this._onWelcome(msg);
        break;
      case "peer_join":
        if (msg.peer) {
          this.peers.set(msg.peer.peer_id, msg.peer);
          this._emitPeers();
          // Ask the new peer for their state in case they have offline edits.
          // Only the lowest existing peer requests it to avoid N peers flooding the joiner.
          const lowest = Math.min(...this.peers.keys());
          if (this.peerId === lowest) {
            this._sendSyncRequest();
          }
        }
        break;
      case "peer_leave":
        this._onPeerLeave(msg.peer_id);
        break;
      case "presence":
        this._onPresence(msg.cursor);
        break;
      case "op":
        this._onOp(msg.payload);
        break;
      case "saved":
        this._onPeerSaved?.(msg.peer_id);
        break;
      case "form_response":
        this._onFormResponse?.(msg);
        break;
      default:
        break;
    }
  }

  _onWelcome(msg) {
    this._clearSyncTimers();
    this._seedFallbackElapsed = false;
    this._welcomed = true;
    this.peerId = msg.peer_id ?? null;
    this.peers.clear();
    for (const peer of msg.peers || []) this.peers.set(peer.peer_id, peer);
    this._emitPeers();

    const self = this.peerId != null ? this.peers.get(this.peerId) : null;
    this.awareness.setLocalState({
      peerId: this.peerId,
      user: {
        name: self?.username || "Someone",
        color: self?.color || "var(--accent)",
      },
    });

    // The backlog may carry doc updates from before we joined — apply them
    // before live traffic; Yjs updates are idempotent, so overlaps are safe.
    for (const ev of msg.catchup || []) this._onMessage(ev);

    if (this.otherPeers().length > 0) {
      // If we seeded while the hub was unreachable and haven't typed past
      // the seed, resolve the double-seed deterministically: the lowest
      // peer_id keeps its copy, everyone else drops theirs and syncs.
      if (this._seeded && this._seedContent != null && this._adapter.matchesSeed(this.ydoc, this._seedContent)) {
        const lowest = Math.min(...this.peers.keys());
        if (this.peerId !== lowest) {
          this.ydoc.transact(() => {
            this._adapter.clear(this.ydoc);
          }, "remote");
          this._seeded = false;
        }
      }
      this._sendSyncRequest();
      if (!this._synced) this._retryTimer = setTimeout(() => {
        this._retryTimer = null;
        if (!this._synced) this._sendSyncRequest();
      }, SYNC_RETRY_MS);
      // If nobody answers (dead peers, foreign clients), fall back to the
      // file content rather than sitting on an empty document.
      if (!this._synced && this._adapter.seedBesidePeers !== false) {
        this._seedTimer = setTimeout(() => {
          this._seedTimer = null;
          this._seedFallbackElapsed = true;
          this._maybeSeed();
        }, SEED_FALLBACK_MS);
      }
    } else {
      this._maybeSeed();
    }
    this._readyResolve?.(this);
  }

  _onPeerLeave(peerId) {
    if (peerId == null) return;
    this.peers.delete(peerId);
    this._emitPeers();
    // Drop that peer's awareness states (matched by the peerId we store in
    // each local state) so its cursors vanish instead of going stale.
    const stale = [];
    for (const [clientId, state] of this.awareness.getStates()) {
      if (state?.peerId === peerId) stale.push(clientId);
    }
    if (stale.length) {
      removeAwarenessStates(this.awareness, stale, "remote");
    }
  }

  _onPresence(cursor) {
    if (!cursor || typeof cursor !== "object" || typeof cursor.d !== "string") {
      return;
    }
    try {
      if (cursor.k === "s1") {
        if (!this.hydrated) return;
        // A peer wants our state: send the diff they are missing (SyncStep 2).
        // Do NOT send another s1 back here — SyncStep 1 is the query, SyncStep 2
        // is the answer; ping-ponging s1 caused infinite feedback loops.
        const reply = Y.encodeStateAsUpdate(this.ydoc, fromB64(cursor.d));
        this._sendPresence({ k: "s2", d: toB64(reply) });
      } else if (cursor.k === "s2") {
        Y.applyUpdate(this.ydoc, fromB64(cursor.d), "remote");
        this._acceptSync();
      } else if (cursor.k === "a") {
        applyAwarenessUpdate(this.awareness, fromB64(cursor.d), "remote");
      }
    } catch {
      // A malformed frame from a peer must not take the session down.
    }
  }

  _onOp(payload) {
    if (!payload || payload.k !== "u" || typeof payload.d !== "string") return;
    try {
      Y.applyUpdate(this.ydoc, fromB64(payload.d), "remote");
      this._acceptSync();
    } catch {
      // ignore malformed update
    }
  }

  _acceptSync() {
    this._synced = true;
    this._pendingContent = null;
    this._clearSyncTimers();
    this._notifyHydrated();
  }

  _maybeSeed() {
    if (this._destroyed || this._synced || !this._adapter.isEmpty(this.ydoc)) return;
    const alone = this.otherPeers().length === 0;
    const allowed = this._welcomed || this._offline;
    const fallback = this._seedFallbackElapsed && this._adapter.seedBesidePeers !== false;
    if (!allowed || (!alone && !fallback)) return;
    const content = this._pendingContent;
    if (content == null) return;
    this._pendingContent = null;
    this._seeded = true;
    this._seedContent = content;
    // Empty files insert nothing — mark seeded first so `hydrated` still
    // flips (and the update event may legitimately never fire).
    this.ydoc.transact(() => {
      this._adapter.seed(this.ydoc, content);
    }, "seed");
    this._notifyHydrated();
  }

  _emitPeers() {
    this._onPeers?.(this.otherPeers());
  }
}
