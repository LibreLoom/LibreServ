/* eslint-disable react-refresh/only-export-components -- albumKey shared with PhotosPage tests */
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Check, Minus, Plus, Search, X } from "lucide-react";
import ModalCard, { EXIT_ANIMATION_MS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { getJson } from "../../lib/api";
import { photoSelectionKey } from "../../hooks/useMultiSelect.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];
const EMPTY_SET = new Set();
const MAX_MEMBERSHIP_REQUESTS = 4;

/**
 * @param {{ home_drive_id: string, id: string }} album
 */
export function albumKey(album) {
  return `${album.home_drive_id}:${album.id}`;
}

/**
 * Edit which albums the selected photos belong to. Every album renders as a
 * single-line pill with a tri-state check: checked = every selected photo is
 * in it, mixed = some are, unchecked = none. Toggling drafts the change;
 * "Apply" adds and removes items to match.
 *
 * @param {{
 *   open: boolean,
 *   albums?: Array<{ id: string, home_drive_id: string, name: string, item_count?: number, shared?: boolean }>,
 *   photos?: Array<{ drive_id: string, path: string }>,
 *   albumsLoading?: boolean,
 *   applying?: boolean,
 *   error?: string | null,
 *   onApply: (changes: Array<{ album: object, add?: object[], remove?: object[] }>, close: () => void) => void,
 *   onCreateAlbum?: (photos: Array<{ drive_id: string, path: string }>, close: () => void) => void,
 *   onClose: () => void,
 *   overlayClassName?: string,
 * }} props
 */
export default function AddToAlbumModal({
  open,
  albums = EMPTY_LIST,
  photos = EMPTY_LIST,
  albumsLoading = false,
  applying = false,
  error = null,
  onApply,
  onCreateAlbum,
  onClose,
  overlayClassName,
}) {
  const [query, setQuery] = useState("");
  const [overrides, setOverrides] = useState(() => new Map());
  const [membership, setMembership] = useState(/** @type {Map<string, Set<string>> | null} */ (null));
  const [membershipLoading, setMembershipLoading] = useState(false);
  const [membershipError, setMembershipError] = useState(null);
  const searchRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  // Keep the dialog mounted through its exit, but unmount it entirely while
  // closed so a closed modal builds no tree when the page re-renders.
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);

  useEffect(() => {
    if (open || !rendered) return undefined;
    const timer = setTimeout(() => setRendered(false), motionIsInstant() ? 0 : EXIT_ANIMATION_MS);
    return () => clearTimeout(timer);
  }, [open, rendered]);

  const photoKeys = useMemo(() => photos.map(photoSelectionKey), [photos]);
  const selected = useMemo(() => new Set(photoKeys), [photoKeys]);
  const deferredQuery = useDeferredValue(query);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset draft UI when the modal opens
    setQuery("");
    setOverrides(new Map());
    setMembershipError(null);
    setMembership(null);
    if (!albums.length || !photos.length) {
      setMembership(new Map());
      setMembershipLoading(false);
      return;
    }
    const request = new AbortController();
    setMembershipLoading(true);
    let batch = [];
    let frame = 0;
    const flush = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      if (batch.length === 0) return;
      const updates = batch;
      batch = [];
      setMembership((previous) => {
        const next = new Map(previous);
        for (const [key, refs] of updates) next.set(key, refs);
        return next;
      });
    };
    let next = 0;
    async function checkAlbums() {
      while (!request.signal.aborted && next < albums.length) {
        const album = albums[next++];
        const refs = new Set();
        try {
          const items = await getJson(
            `/api/v1/photos/albums/${album.home_drive_id}/${album.id}/items`,
            { signal: request.signal },
          );
          for (const item of Array.isArray(items) ? items : EMPTY_LIST) {
            const key = photoSelectionKey(item);
            if (selected.has(key)) refs.add(key);
          }
        } catch {
          if (request.signal.aborted) return;
          setMembershipError(
            "Luna could not check every album. Some albums may not show the photos they already hold.",
          );
        }
        if (request.signal.aborted) return;
        batch.push([albumKey(album), refs]);
        if (!frame) frame = window.requestAnimationFrame(flush);
      }
    }
    Promise.all(Array.from({ length: Math.min(albums.length, MAX_MEMBERSHIP_REQUESTS) }, checkAlbums)).then(() => {
      if (request.signal.aborted) return;
      flush();
      setMembershipLoading(false);
    });
    return () => {
      request.abort();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [open, albums, selected]);

  const albumNames = useMemo(
    () => albums.map((album) => ({ album, search: album.name.toLowerCase() })),
    [albums],
  );
  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase();
    if (!needle) return albums;
    return albumNames.filter(({ search }) => search.includes(needle)).map(({ album }) => album);
  }, [albums, albumNames, deferredQuery]);

  /** How many of the selected photos an album already holds. */
  const inCount = (key) => {
    const refs = membership?.get(key);
    if (!refs) return 0;
    return refs.size;
  };

  /** "checked" | "mixed" | "unchecked" — what the pill should display. */
  const stateFor = (key) => {
    if (overrides.has(key)) return overrides.get(key) ? "checked" : "unchecked";
    const n = inCount(key);
    if (n === 0) return "unchecked";
    return n >= selected.size ? "checked" : "mixed";
  };

  const toggle = (key) => {
    haptic("selection");
    setOverrides((prev) => {
      const next = new Map(prev);
      next.set(key, stateFor(key) !== "checked");
      return next;
    });
  };

  const changes = useMemo(() => {
    const list = [];
    for (const album of albums) {
      const key = albumKey(album);
      if (!overrides.has(key)) continue;
      const refs = membership?.get(key) || EMPTY_SET;
      const want = overrides.get(key);
      const match = photos.filter((_photo, index) => want !== refs.has(photoKeys[index]));
      if (match.length) list.push(want ? { album, add: match } : { album, remove: match });
    }
    return list;
  }, [albums, overrides, membership, photos, photoKeys]);

  const noAlbums = !albumsLoading && albums.length === 0;
  const emptyCopy =
    photos.length === 1
      ? "No albums yet. Create one to add this photo."
      : photos.length > 1
        ? "No albums yet. Create one to add these photos."
        : "No albums yet. Create one to add photos to it.";

  if (!rendered) return null;

  return (
    <ModalCard
      open={open}
      title="Add to album"
      onClose={onClose}
      overlayClassName={overlayClassName}
      initialFocusRef={searchRef}
    >
      {({ close }) => (
        <div className="space-y-4">
          <ModalErrorNotice error={error || membershipError} />

          {albumsLoading ? (
            <div
              className="flex items-center justify-center gap-3 py-10 text-primary"
              role="status"
              aria-live="polite"
            >
              <p className="text-sm font-mono">Loading albums…</p>
              <Spinner size="lg" decorative className="text-primary" />
            </div>
          ) : noAlbums ? (
            <p className="text-sm text-primary">{emptyCopy}</p>
          ) : (
            <>
              <div>
                <FieldLabel htmlFor="add-to-album-search" surface="secondary">
                  Find an album
                </FieldLabel>
                <div className="relative">
                  <Search
                    size={16}
                    className="absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    id="add-to-album-search"
                    ref={searchRef}
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search albums…"
                    aria-label="Search albums"
                    disabled={applying}
                    className="w-full rounded-pill surface-primary border-2 border-secondary/30 pl-11 pr-4 py-2 text-sm outline-none focus:border-accent disabled:opacity-50"
                  />
                </div>
              </div>

              <div
                role="group"
                aria-label="Albums"
                className="max-h-64 overflow-y-auto overscroll-contain space-y-1 rounded-large-element surface-primary p-2 border-2 border-secondary/20"
              >
                {filtered.length === 0 ? (
                  <p className="px-3 py-4 text-sm text-secondary">
                    No albums match “{deferredQuery.trim()}”. Try another name.
                  </p>
                ) : (
                  filtered.map((album) => {
                    const key = albumKey(album);
                    const state = stateFor(key);
                    const checked = state === "checked";
                    return (
                      <button
                        key={key}
                        type="button"
                        role="checkbox"
                        aria-checked={state === "mixed" ? "mixed" : checked}
                        disabled={applying || (photoKeys.length > 0 && !membership?.has(key))}
                        onClick={() => toggle(key)}
                        className={cn(
                          "w-full flex items-center gap-2.5 rounded-pill px-3 py-1.5 text-left m-state",
                          "outline-none no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-primary",
                          "disabled:opacity-50 disabled:cursor-not-allowed",
                          checked
                            ? "bg-secondary/10 hover:bg-secondary/20"
                            : "bg-transparent hover:bg-secondary/10",
                        )}
                      >
                        <span
                          className={cn(
                            "size-5 shrink-0 rounded-full border-2 flex items-center justify-center m-state",
                            checked || state === "mixed"
                              ? "border-secondary surface-secondary"
                              : "border-secondary/50",
                          )}
                          aria-hidden="true"
                        >
                          {checked ? (
                            <Check size={12} />
                          ) : state === "mixed" ? (
                            <Minus size={12} />
                          ) : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-mono text-sm">{album.name}</span>
                          <span className="font-mono text-xs">
                            {typeof album.item_count === "number"
                              ? ` · ${album.item_count} ${album.item_count === 1 ? "item" : "items"}`
                              : ""}
                          </span>
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
              {membershipLoading && (
                <p className="flex items-center gap-2 text-xs text-primary" role="status">
                  <Spinner size="sm" decorative /> Checking what is already inside…
                </p>
              )}
            </>
          )}

          <div className="flex gap-3 justify-end pt-1">
            {noAlbums ? (
              onCreateAlbum ? (
                <>
                  <Button
                    variant="primary"
                    surface="secondary"
                    onClick={() => onCreateAlbum(photos, close)}
                  >
                    <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                    New album
                  </Button>
                  <Button
                    variant="outline"
                    surface="secondary"
                    onClick={close}
                  >
                    <X size={ICON_SIZE.sm} aria-hidden="true" />
                    Cancel
                  </Button>
                </>
              ) : (
                <Button
                  variant="outline"
                  surface="secondary"
                  onClick={close}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Close
                </Button>
              )
            ) : albumsLoading ? (
              <Button
                variant="outline"
                surface="secondary"
                onClick={close}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Cancel
              </Button>
            ) : (
              <>
                <Button
                  variant="primary"
                  surface="secondary"
                  disabled={changes.length === 0}
                  loading={applying}
                  onClick={() => {
                    if (!changes.length) return;
                    onApply(changes, close);
                  }}
                >
                  <Check size={ICON_SIZE.sm} aria-hidden="true" />
                  Apply
                </Button>
                <Button
                  variant="outline"
                  surface="secondary"
                  onClick={close}
                  disabled={applying}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Cancel
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </ModalCard>
  );
}

AddToAlbumModal.propTypes = {
  open: PropTypes.bool.isRequired,
  albums: PropTypes.arrayOf(
    PropTypes.shape({
      id: PropTypes.string.isRequired,
      home_drive_id: PropTypes.string.isRequired,
      name: PropTypes.string.isRequired,
      item_count: PropTypes.number,
      shared: PropTypes.bool,
    }),
  ),
  photos: PropTypes.arrayOf(
    PropTypes.shape({
      drive_id: PropTypes.string,
      path: PropTypes.string,
    }),
  ),
  albumsLoading: PropTypes.bool,
  applying: PropTypes.bool,
  error: PropTypes.string,
  onApply: PropTypes.func.isRequired,
  onCreateAlbum: PropTypes.func,
  onClose: PropTypes.func.isRequired,
  overlayClassName: PropTypes.string,
};
