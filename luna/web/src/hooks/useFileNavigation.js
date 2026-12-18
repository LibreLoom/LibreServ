import { useCallback, useMemo, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { canViewerOpen } from "../lib/officeConvert.js";
import { isLightboxMedia, viewerNeedsSession } from "../lib/fileKinds.js";
import { isTrashPath, joinPath, parentPath, pathBasename } from "../lib/paths.js";
import { pathContains } from "../lib/shareTree.js";

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

/** @param {{ defaultFile?: string | null, singleFile?: boolean }} [opts] */
export default function useFileNavigation({ defaultFile = null, singleFile = false } = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [singleClosedAt, setSingleClosedAt] = useState(/** @type {string | null} */ (null));

  const rawPath = searchParams.get("path") || "";
  const path = singleFile ? "" : rawPath;
  const selectPath = searchParams.get("select") || "";
  const messageParam = searchParams.get("message") || "";
  const messageId = /^\d+$/.test(messageParam) ? Number(messageParam) : null;
  const inTrash = isTrashPath(path);
  const fileParam = searchParams.get("file") || searchParams.get("open") || "";
  const rawHash = location.hash ? safeDecode(location.hash.replace(/^#/, "")) : "";
  const hashCandidate = rawHash && rawHash !== "main-content" ? rawHash : "";
  const candidateFile = fileParam || hashCandidate;

  const viewerPath = useMemo(() => {
    if (singleFile) {
      // Closing must win while the router is still removing ?file=. A new
      // visit with that parameter may reopen the file, including the same URL.
      const closed = singleClosedAt !== null && (!fileParam || singleClosedAt === location.key);
      return closed ? null : defaultFile;
    }
    if (!candidateFile) return null;
    const name = pathBasename(candidateFile);
    // Trash is read-only: preview kinds open fine, but office, forms, and
    // diagrams need a writable editor session — they stay closed there.
    if (!name || !canViewerOpen(name) || (inTrash && viewerNeedsSession(name))) {
      return null;
    }
    if (candidateFile.includes("/")) {
      return candidateFile;
    }
    return joinPath(path, candidateFile);
  }, [singleFile, singleClosedAt, location.key, fileParam, defaultFile, inTrash, candidateFile, path]);

  const onViewerPathChange = useCallback((next) => {
    if (singleFile) {
      setSingleClosedAt(next == null ? location.key : null);
      if (next == null && (searchParams.has("file") || searchParams.has("open"))) {
        const params = new URLSearchParams(searchParams);
        params.delete("file");
        params.delete("open");
        setSearchParams(params, { replace: true });
      }
      return;
    }
    const params = new URLSearchParams(searchParams);
    if (next) {
      const dir = parentPath(next);
      // When `dir` isn't the folder being browsed, `next` isn't a leaf of
      // it — a grant's virtual root IS the file, or a full-path `?file=`
      // deep link. The param then carries the whole path, and `path` only
      // ever moves down into the tree: ancestors of a grant aren't
      // browsable, so `path` must never climb to one.
      params.set("file", dir === path ? pathBasename(next) : next);
      if (dir !== null && dir !== path && pathContains(path, dir)) {
        if (dir) params.set("path", dir);
        else params.delete("path");
      }
      params.delete("select");
      params.delete("open");
      params.delete("message");
      const media = isLightboxMedia(pathBasename(next));
      if (media && !viewerPath) {
        // Opening the photo viewer from a folder pushes one history entry so
        // browser Back closes the viewer and returns to this same folder.
        setSearchParams(params, { replace: false, state: { lunaFileLightbox: true } });
      } else if (media) {
        // Moving between photos inside the viewer replaces the entry while
        // keeping its push marker so one Back still returns to the folder.
        setSearchParams(params, { replace: true, state: location.state });
      } else {
        // Non-media viewers replace the current entry so one Back leaves the
        // folder instead of closing the editor first.
        setSearchParams(params, { replace: true });
      }
    } else {
      if (location.state?.lunaFileLightbox) {
        navigate(-1);
        return;
      }
      params.delete("file");
      params.delete("open");
      params.delete("message");
      const search = params.toString();
      navigate(
        { pathname: location.pathname, search: search ? `?${search}` : "", hash: "" },
        { replace: true },
      );
    }
  }, [singleFile, searchParams, setSearchParams, navigate, location.pathname, location.key, location.state, path, viewerPath]);

  const onPathChange = useCallback((next) => {
    const params = new URLSearchParams(searchParams);
    if (next && !singleFile) params.set("path", next);
    else params.delete("path");
    params.delete("select");
    params.delete("file");
    params.delete("open");
    params.delete("message");
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams, singleFile]);

  const clearSelectParam = useCallback(() => {
    if (!searchParams.has("select")) return;
    const params = new URLSearchParams(searchParams);
    params.delete("select");
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  return {
    path,
    selectPath,
    inTrash,
    viewerPath,
    messageId,
    onPathChange,
    onViewerPathChange,
    clearSelectParam,
  };
}
