import { Suspense, startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Download, Image as ImageIcon, Lock, LockOpen, X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { getJson } from "../lib/api";
import { CAP, hasCap } from "../lib/access.js";
import { FileSourceProvider, fileListKey, shareSource } from "../lib/fileSource.jsx";
import { takeEarlyShareAlbum, takeEarlyShareList, takeEarlyShareMeta } from "../lib/shareEarly.js";
import { parentPath, pathBasename } from "../lib/paths.js";
import { perfSinceNavigation } from "../lib/perf.js";
import DriveFileExplorer from "../components/files/DriveFileExplorer.jsx";
import UploadFilesPanel from "../components/files/UploadFilesPanel.jsx";
import useFileNavigation from "../hooks/useFileNavigation.js";
import { useFileOps, useFileOpsState } from "../context/FileOpsContext.jsx";
import DocumentLoadingScreen from "../components/files/DocumentLoadingScreen.jsx";
import PhotoThumb from "../components/photos/PhotoThumb.jsx";
import {
  resolveDisplaySrc,
  resolveDownloadSrc,
} from "../components/photos/lightboxConstants.js";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import useMultiSelect, { photoSelectionKey } from "../hooks/useMultiSelect.js";
import { resetSelectMode, setSelectMode } from "../components/photos/selectModeStore.js";
import usePageTitle from "../hooks/usePageTitle.js";
import lazyWithPreload from "../lib/lazyWithPreload.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const FormResponder = lazyWithPreload(() => import("../components/files/forms/FormResponder.jsx"));
// The file task card brings in the animation library; keep it out of the share
// link's first download (W15) and mount it only when a guest starts an action.
const FileOpsDock = lazyWithPreload(() => import("../components/files/fileOps/FileOpsDock.jsx"));
const PhotoLightbox = lazyWithPreload(() => import("../components/photos/PhotoLightbox.jsx"));

const lightboxFallback = (
  <div className="pointer-events-none fixed inset-0 z-[80] grid place-items-center">
    <Spinner decorative />
  </div>
);
const hasVisibleOps = (/** @type {import("../lib/fileOps/store.js").FileOpsState} */ state) => state.ops.some((op) => op.shown);

/** @typedef {import("../components/photos/PhotoThumb.jsx").PhotosPhoto} PhotosPhoto */

function GuestFileOpsDock() {
  const visible = useFileOpsState(hasVisibleOps);
  const [wanted, setWanted] = useState(false);
  if (visible && !wanted) setWanted(true);
  if (!wanted) return null;
  return (
    <Suspense fallback={null}>
      <FileOpsDock />
    </Suspense>
  );
}

function FormSharePaint() {
  useEffect(() => {
    perfSinceNavigation("W15", { path: /^\/s\// });
  }, []);
  return null;
}

function isMediaName(name) {
  return /\.(jpe?g|png|gif|webp|avif|heic|heif|mp4|mov|webm|mkv|avi|m4v)$/i.test(name || "");
}

export default function PublicSharePage() {
  const { token } = useParams();
  return <PublicShareSession key={token} />;
}

function PublicShareSession() {
  const { token } = useParams();
  const queryClient = useQueryClient();
  const fileOps = useFileOps();
  const [password, setPassword] = useState("");
  const [needPassword, setNeedPassword] = useState(false);
  const [submittedPassword, setSubmittedPassword] = useState("");
  const [passwordPrompt, setPasswordPrompt] = useState("");
  const [error, setError] = useState("");
  /** The link's meta payload: { kind, name?, size?, item_count?, caps }. */
  const [meta, setMeta] = useState(null);
  usePageTitle(meta?.name || "Shared with you");
  /** Resolved `kind: "form"` payload — a respond link mounts the responder. */
  const [formDoc, setFormDoc] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploadError, setUploadError] = useState("");
  const [batchDone, setBatchDone] = useState(false);
  const [lightbox, setLightbox] = useState(/** @type {{ key: string, originEl?: HTMLElement|null }|null} */ (null));
  const [passwordRetry, setPasswordRetry] = useState(0);
  const sentinel = useRef(null);

  function authHeaders(extra = {}) {
    const headers = { ...extra };
    if (submittedPassword) headers["X-Share-Password"] = submittedPassword;
    return headers;
  }

  const kind = meta?.kind || "";
  const caps = meta?.caps || "";
  const canView = hasCap(caps, CAP.VIEW);
  const canUpload = hasCap(caps, CAP.UPLOAD);
  const isDropbox = kind === "dropbox";
  const isFolder = kind === "folder";
  const isFile = kind === "file";
  const isAlbum = kind === "album";

  const {
    path: rel,
    selectPath,
    viewerPath,
    onPathChange: openRel,
    onViewerPathChange: handleViewerPathChange,
    clearSelectParam,
  } = useFileNavigation({ defaultFile: meta?.name || null, singleFile: isFile });

  const source = useMemo(
    () =>
      shareSource({
        token: token || "",
        password: submittedPassword,
        kind: kind || "folder",
        fileName: meta?.name || "",
        caps,
      }),
    [token, submittedPassword, kind, meta?.name, caps],
  );

  // Album items page in separately — they paginate.
  const album = useInfiniteQuery({
    queryKey: ["public-link-items", token],
    initialPageParam: 0,
    enabled: isAlbum && canView && !needPassword,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams();
      params.set("limit", "80");
      params.set("offset", String(pageParam || 0));
      return getJson(`/s/${token}/items?${params}`, { headers: authHeaders() });
    },
    getNextPageParam: (last) =>
      last?.has_more ? (last.next_offset ?? (last.items?.length || 0)) : undefined,
  });
  const albumPages = useMemo(() => album.data?.pages || [], [album.data?.pages]);
  const albumItems = useMemo(
    () => /** @type {PhotosPhoto[]} */ (albumPages.flatMap((p) => p.items || [])),
    [albumPages],
  );
  const selection = useMultiSelect({ items: albumItems });
  // The cells read the mode from the store (see selectModeStore).
  useEffect(() => {
    setSelectMode(selection.selectMode);
  }, [selection.selectMode]);
  useEffect(() => () => resetSelectMode(), []);
  const openAlbumPhoto = useCallback((photo, originEl = null) => {
    // Low priority: let the tile's press release paint before the viewer mounts.
    startTransition(() => setLightbox({ key: photoSelectionKey(photo), originEl }));
  }, []);

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = album;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !album.hasNextPage) return undefined;
    const io = new IntersectionObserver(
      (list) => {
        if (list.some((e) => e.isIntersecting)) loadMore();
      },
      { rootMargin: "1000px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [album.hasNextPage, loadMore, albumItems.length]);

  // W15 (luna/perf): a guest's first screen. Files and folders end in
  // FileBrowser once the listing is up; the form ends inside its Suspense boundary.
  const guestScreenShown = !loading && !needPassword && !error
    && (isDropbox || (isAlbum && !album.isLoading));
  useEffect(() => {
    if (guestScreenShown) perfSinceNavigation("W15", { path: /^\/s\// });
  }, [guestScreenShown]);

  useEffect(() => {
    let alive = true;
    async function load() {
      setLoading(true);
      setError("");
      setPasswordPrompt("");
      setMeta(null);
      setFormDoc(null);
      try {
        // Meta describes the link, not the folder you're standing in — fetch
        // it once so navigating never remounts the explorer (that remount is
        // what killed the browser's transition animation).
        // The first open may already have its answer (lib/shareEarly.js).
        const early = submittedPassword ? null : takeEarlyShareMeta(token || "");
        const params = new URLSearchParams({ meta: "1" });
        const res = await (early || fetch(`/s/${token}?${params}`, {
          headers: { Accept: "application/json", ...authHeaders() },
        }));
        const type = res.headers.get("content-type") || "";
        if (res.status === 401) {
          if (alive) {
            setNeedPassword(true);
            if (submittedPassword) {
              setError("That password is wrong. Try again.");
            } else {
              setPasswordPrompt("This link needs its password.");
            }
          }
          return;
        }
        if (res.status === 410) {
          if (alive) setError("This link expired or was removed. Ask the person who sent it for a new link.");
          return;
        }
        if (res.status === 404) {
          if (alive) setError("This link doesn't exist, or the files aren't on Luna right now.");
          return;
        }
        if (!res.ok) {
          const data = type.includes("json") ? await res.json().catch(() => ({})) : {};
          if (alive) setError(data.error || "Luna couldn't open this link.");
          return;
        }
        if (!type.includes("json")) {
          // Non-JSON means the link streamed bytes — treat as a file.
          if (alive) {
            setNeedPassword(false);
            setMeta({ kind: "file", name: "download", caps });
          }
          return;
        }
        const data = await res.json();
        if (!alive) return;
        setNeedPassword(false);
        if (data.kind === "form") {
          FormResponder.preload().catch(() => {});
          setFormDoc(data);
          return;
        }
        // An album's first page may already have been fetched while this page
        // loaded. Seed the infinite query before it mounts so the guest skips
        // the second round trip.
        if (early && data.kind === "album") {
          const earlyAlbum = takeEarlyShareAlbum(token || "");
          if (earlyAlbum) {
            const page = await earlyAlbum.catch(() => null);
            if (!alive) return;
            if (page && Array.isArray(page.items)) {
              queryClient.setQueryData(["public-link-items", token], {
                pages: [page],
                pageParams: [0],
              });
            }
          }
        }
        // Hand the early listing to the folder view before it mounts, so it
        // doesn't ask again. A listing that failed is asked for as usual.
        const startPath = new URLSearchParams(window.location.search).get("path") || "";
        const earlyList = early && (data.kind === "folder" || data.kind === "file")
          ? takeEarlyShareList(token || "", startPath)
          : null;
        if (earlyList) {
          const src = shareSource({ token: token || "", password: "", kind: data.kind, fileName: data.name || "", caps: data.caps || "" });
          queryClient.prefetchQuery({
            queryKey: fileListKey(src, token || "", startPath),
            queryFn: async ({ signal }) => (await earlyList) ?? src.listDir(token || "", startPath, signal),
          });
        }
        setMeta(data);
      } catch {
        if (alive) setError("Could not reach Luna. Check your connection and try again.");
      } finally {
        if (alive) setLoading(false);
      }
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, submittedPassword, passwordRetry]);

  // URL builders so the real browser's links stay on /s/{token}.
  const shareFolderHref = useCallback(
    (_driveId, folderPath) =>
      `/s/${token}${folderPath ? `?path=${encodeURIComponent(folderPath)}` : ""}`,
    [token],
  );
  const shareFileHref = useCallback(
    (_driveId, filePath) => {
      const dir = parentPath(filePath) ?? "";
      const params = new URLSearchParams();
      if (dir) params.set("path", dir);
      params.set("file", pathBasename(filePath));
      return `/s/${token}?${params}`;
    },
    [token],
  );

  /**
   * Hand a pick or drop to the file task card. Drop-box links never ask
   * about clashes (Luna renames), so nothing here handles decisions.
   * @param {{ dropped: import("../lib/collectUploadFiles.js").DroppedItems } | { files: File[] }} input
   */
  function addFiles(input) {
    setUploadError("");
    setBatchDone(false);
    /** @type {{ files: File[] } | { dropped: import("../lib/collectUploadFiles.js").DroppedItems }} */
    let request;
    if ("dropped" in input) {
      let { entries, files } = input.dropped;
      let skippedMedia = 0;
      if (isAlbum) {
        // Album links only take photos and videos — the server enforces it
        // too, but skipping early keeps the error readable.
        const keptEntries = entries.filter((e) => e.isFile && isMediaName(e.name));
        const keptFiles = files.filter((f) => isMediaName(f.name));
        skippedMedia = entries.length - keptEntries.length + files.length - keptFiles.length;
        entries = keptEntries;
        files = keptFiles;
      }
      if (skippedMedia > 0) setUploadError("Only photos and videos can go in this album.");
      if (!entries.length && !files.length) return;
      request = { dropped: { entries, files } };
    } else {
      const picked = isAlbum ? input.files.filter((f) => isMediaName(f.name)) : input.files;
      if (picked.length < input.files.length) {
        // Same as a drop: skip what doesn't belong and upload the rest.
        setUploadError("Only photos and videos can go in this album.");
        if (!picked.length) return;
      }
      const files = picked.filter((f) => f.size > 0);
      // Only the picker skips empty files; a drop uploads them. Say what
      // happened here, not a rule that the drop path breaks.
      if (!files.length) {
        if (picked.length) {
          setUploadError(`Skipped ${picked.length} empty file${picked.length === 1 ? "" : "s"}. Nothing to upload.`);
        }
        return;
      }
      if (files.length < picked.length) {
        const skipped = picked.length - files.length;
        setUploadError(`Skipped ${skipped} empty file${skipped === 1 ? "" : "s"}.`);
      }
      request = { files };
    }
    fileOps.startUpload({
      // shareSource() types `kind` as a plain string; the store wants the literal union.
      source: /** @type {import("../lib/fileSource.jsx").FileSource} */ (/** @type {unknown} */ (source)),
      driveId: token || "",
      ...request,
      invalidateKeys: isAlbum ? [["public-link-items", token]] : [],
      afterFinish: () => setBatchDone(true),
    });
  }

  function albumContentSrc(photo) {
    return photo?.content || photo?.thumb || "";
  }
  function albumDownloadSrc(photo) {
    return photo?.download || photo?.content || photo?.thumb || "";
  }
  function downloadSelected() {
    for (const photo of /** @type {PhotosPhoto[]} */ (selection.getSelectedItems())) {
      const href = albumDownloadSrc(photo);
      if (!href) continue;
      const a = document.createElement("a");
      a.href = href;
      a.download = photo.name || "photo";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  // Until we know what the link holds, show the same full-screen loader the
  // document editors use — it reads right whether a form or files follow.
  const opening = (
    <div className="h-dvh surface-primary">
      <DocumentLoadingScreen label="Opening the shared link…" />
    </div>
  );
  if (loading && !needPassword && !error) return opening;

  // Respond links take over the whole page — the form, as the editor laid it out.
  if (formDoc && !needPassword) {
    return (
      <div className="m-late flex min-h-screen flex-col surface-primary">
        {error && (
          <div className="p-4">
            <PageNotice variant="error">{error}</PageNotice>
          </div>
        )}
        <Suspense fallback={opening}>
          <FormResponder
            token={token}
            form={formDoc.form && typeof formDoc.form === "object" ? formDoc.form : {}}
            sharePassword={submittedPassword}
            version={typeof formDoc.form_version === "string" ? formDoc.form_version : ""}
            accepting={formDoc.accepting !== false}
            full={formDoc.full === true}
            closedMessage={typeof formDoc.closed_message === "string" ? formDoc.closed_message : ""}
          />
          <FormSharePaint />
        </Suspense>
      </div>
    );
  }

  if (isAlbum && !needPassword) {
    if (album.isLoading && !error) return opening;
    const title = meta?.name || "Shared album";
    const lightboxIndex = lightbox
      ? Math.max(0, selection.indexOfKey(lightbox.key))
      : 0;
    const lightboxPhoto = albumItems[lightboxIndex];
    return (
      <div className="min-h-screen surface-primary">
        <Page title={title} titleId="public-album-title">
          <GuestFileOpsDock />
          {error && <PageNotice variant="error" className="mb-4">{error}</PageNotice>}
          {album.isLoading ? null : (
            <>
              {canView && (
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm">
                    {meta?.item_count ?? albumItems.length} {(meta?.item_count ?? albumItems.length) === 1 ? "item" : "items"}
                    {canUpload ? " · You can add photos and videos" : " · View only"}
                    {album.hasNextPage ? " · More available" : ""}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant={selection.selectMode ? "secondary" : "outline"}
                      surface="primary"
                      size="sm"
                      onClick={() => (selection.selectMode ? selection.exit() : selection.enter())}
                    >
                      {selection.selectMode
                        ? <X size={ICON_SIZE.sm} aria-hidden="true" />
                        : <Check size={ICON_SIZE.sm} aria-hidden="true" />}
                      {selection.selectMode ? "Cancel" : "Select"}
                    </Button>
                    {selection.selectMode && selection.selectedCount > 0 && (
                      <Button
                        type="button"
                        variant="secondary"
                        surface="primary"
                        size="sm"
                        onClick={downloadSelected}
                      >
                        <Download size={16} />
                        Download selected ({selection.selectedCount})
                      </Button>
                    )}
                    <Button variant="secondary" surface="primary" size="sm" asChild>
                      <a href={`/s/${token}/zip`}>
                        <Download size={16} />
                        Download album
                      </a>
                    </Button>
                  </div>
                </div>
              )}
              {canUpload && (
                <UploadFilesPanel
                  title="Add photos"
                  accept="image/*,video/*"
                  onUploadFiles={addFiles}
                  error={uploadError || null}
                />
              )}
              {canView && (albumItems.length === 0 ? (
                <EmptyState
                  icon={ImageIcon}
                  title="No photos yet"
                  description={
                    canUpload
                      ? "Be the first to add a photo or video to this album."
                      : "Nothing has been added to this album yet."
                  }
                />
              ) : (
                <div className="m-late grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-5">
                  {albumItems.map((photo) => (
                    <PhotoThumb
                      key={photoSelectionKey(photo) || `${photo.drive_id}/${photo.path}`}
                      photo={photo}
                      selected={selection.selected.has(photoSelectionKey(photo))}
                      onToggle={selection.toggle}
                      onLongPress={selection.toggle}
                      onOpen={openAlbumPhoto}
                    />
                  ))}
                </div>
              ))}
              <div ref={sentinel} className="h-8" aria-hidden="true" />
              {album.isFetchingNextPage && (
                <p className="py-4 text-center font-mono text-sm">Loading more…</p>
              )}
            </>
          )}
          {lightbox && lightboxPhoto && (
            <Suspense fallback={lightboxFallback}>
              <PhotoLightbox
                mode="guest"
                photos={albumItems}
                index={lightboxIndex}
                originEl={lightbox.originEl || null}
                contentSrc={resolveDisplaySrc(lightboxPhoto, {
                  contentSrc: albumContentSrc(lightboxPhoto),
                })}
                srcFor={albumContentSrc}
                downloadSrc={resolveDownloadSrc(lightboxPhoto, {
                  downloadSrc: albumDownloadSrc(lightboxPhoto),
                })}
                onClose={() => setLightbox(null)}
                onIndexChange={(i) => {
                  const next = albumItems[i];
                  if (next) {
                    setLightbox((prev) => (
                      prev ? { ...prev, key: photoSelectionKey(next) } : { key: photoSelectionKey(next) }
                    ));
                  }
                }}
              />
            </Suspense>
          )}
        </Page>
      </div>
    );
  }

  // Folders and single files mount the same explorer the signed-in Files
  // page uses — the share source carries the link's caps, so only the
  // permission-scoped affordances differ. Drop boxes get the minimal
  // upload-only surface: no listing, no New, no browsing.
  const driveLike = isFolder || isFile;

  return (
    <div className="min-h-screen surface-primary">
      <Page
        title={meta?.name || "Shared with you"}
        titleId="public-share-title"
      >
        <GuestFileOpsDock />
        {(error || (needPassword && passwordPrompt)) && (
          <PageNotice variant="error" className="mb-4">{error || passwordPrompt}</PageNotice>
        )}
        {uploadError && !isDropbox && <PageNotice variant="error" className="mb-4">{uploadError}</PageNotice>}

        {needPassword && (
          <Card late icon={Lock} title="This link is locked">
            <p className="text-primary text-sm">
              The person who sent this chose a password. Type it to open the link.
            </p>
            <form
              className="mt-4 space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                setError("");
                setPasswordPrompt("");
                setSubmittedPassword(password);
                setPasswordRetry((n) => n + 1);
              }}
            >
              <ShakeTarget shake={error}>
                <input
                  type="password"
                  className="w-full rounded-pill surface-primary border-2 border-secondary/30 px-4 py-2 text-sm"
                  placeholder="Password for this link"
                  aria-label="Password for this link"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError("");
                  }}
                  autoComplete="off"
                />
              </ShakeTarget>
              <Button type="submit" variant="primary" fullWidth><LockOpen size={ICON_SIZE.sm} aria-hidden="true" /> Open</Button>
            </form>
          </Card>
        )}

        {isDropbox && meta && !needPassword && !loading && (
          <div className="m-late">
          <UploadFilesPanel
            onUploadFiles={addFiles}
            error={uploadError || null}
          >
            {batchDone && (
              <p className="text-primary text-sm mt-3">Files uploaded.</p>
            )}
          </UploadFilesPanel>
          </div>
        )}

        {driveLike && meta && !needPassword && !loading && (
          <div className="m-late">
          <FileSourceProvider source={source}>
            <DriveFileExplorer
              driveId={token || ""}
              driveLabel={meta.name || "Shared files"}
              drives={[{ id: token || "", label: meta.name || "Shared files" }]}
              path={rel}
              onPathChange={openRel}
              viewerPath={viewerPath}
              onViewerPathChange={handleViewerPathChange}
              selectPath={selectPath || null}
              onSelectPathApplied={clearSelectParam}
              linkNavigation
              folderHref={shareFolderHref}
              fileHref={shareFileHref}
            />
          </FileSourceProvider>
          </div>
        )}
      </Page>
    </div>
  );
}
