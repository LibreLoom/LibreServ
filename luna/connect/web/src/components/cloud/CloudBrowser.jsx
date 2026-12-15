import { useEffect, useId, useState } from "react";
import { ArrowLeft, ChevronRight, Download, File as FileIcon, Folder } from "lucide-react";
import { Button } from "../ui/button.jsx";
import { ProgressBar } from "../ui/progress.jsx";
import { Select } from "../ui/select.jsx";
import { groupByStarter, loadTree } from "../../lib/cloudUnlock.js";
import { downloadFile, downloadFolder } from "../../lib/cloudDownload.js";
import { subscribeDownloadProgress } from "../../lib/downloadProgress.js";
import { baseName, filesUnder, formatSize, formatWhen, listFolder, versionLabel } from "../../lib/cloudTree.js";
import { Chip, ROW_CLASS, RowIcon } from "./Chip.jsx";
import { BackupRow } from "./BackupRow.jsx";
import { PrivateItemsRow } from "./PrivateItemsRow.jsx";
import { InlineError } from "../ui/inline-error.jsx";

/**
 * @param {import("../../lib/cloudDownload.js").DownloadProgress | null} progress
 * @returns {number | null}
 */
function progressPercent(progress) {
  if (!progress) return null;
  if (progress.phase === "saving") return 100;
  if (progress.phase === "packing") {
    return progress.filesTotal > 0 ? (progress.filesDone / progress.filesTotal) * 100 : null;
  }
  if (progress.totalBytes > 0) return (progress.loadedBytes / progress.totalBytes) * 100;
  if (progress.filesTotal > 0) return (progress.filesDone / progress.filesTotal) * 100;
  return null;
}

/**
 * Backups grouped by who started them, with a version picker and downloads.
 * @param {{ source: import("../../lib/cloudSource.js").CloudSource,
 *   backups: import("../../lib/cloudUnlock.js").CloudBackup[],
 *   showPrivateArea?: boolean,
 *   groupActions?: (group: { startedBy: string, name: string, backups: import("../../lib/cloudUnlock.js").CloudBackup[] }) => import("react").ReactNode,
 *   backupActions?: (backup: import("../../lib/cloudUnlock.js").CloudBackup) => import("react").ReactNode }} props
 */
export function CloudBrowser({ source, backups, showPrivateArea = false, groupActions, backupActions }) {
  const versionId = useId();
  const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null));
  const [versionIdx, setVersionIdx] = useState(0);
  const [folder, setFolder] = useState("");
  const [tree, setTree] = useState({ key: "", entries: /** @type {any[] | null} */ (null), error: "" });
  const [downloading, setDownloading] = useState(false);
  const [downloadJob, setDownloadJob] = useState(
    /** @type {{ label: string, progress: import("../../lib/cloudDownload.js").DownloadProgress | null } | null} */ (null),
  );
  const [downloadError, setDownloadError] = useState("");

  const selected = backups.find((b) => b.protectionId === selectedId) || null;
  const version = selected ? selected.versions[versionIdx] : null;
  const treeKey = selected && version ? `${selected.protectionId}:${version.snapshotId}` : "";

  useEffect(() => {
    return subscribeDownloadProgress((progress) => {
      setDownloadJob((current) => (current ? { ...current, progress } : current));
    });
  }, []);

  useEffect(() => {
    if (!selected || !version) return undefined;
    let cancelled = false;
    loadTree(source, selected, version).then(
      (entries) => {
        if (!cancelled) setTree({ key: treeKey, entries, error: "" });
      },
      (err) => {
        if (!cancelled) setTree({ key: treeKey, entries: null, error: err.message });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selected, version, source, treeKey]);

  function openBackup(protectionId) {
    setSelectedId(protectionId);
    setVersionIdx(0);
    setFolder("");
    setDownloadError("");
    setDownloadJob(null);
  }

  function closeBackup() {
    setSelectedId(null);
    setFolder("");
    setDownloadError("");
    setDownloadJob(null);
  }

  function changeVersion(index) {
    setVersionIdx(index);
    setFolder("");
    setDownloadError("");
    setDownloadJob(null);
  }

  /**
   * @param {string} label
   * @param {() => Promise<void>} task
   */
  async function run(label, task) {
    setDownloading(true);
    setDownloadError("");
    setDownloadJob({ label, progress: null });
    try {
      await task();
    } catch (err) {
      setDownloadError(err.message);
    } finally {
      setDownloading(false);
      setDownloadJob(null);
    }
  }

  if (!selected) {
    const groups = groupByStarter(backups);
    const privateBackups = backups.filter((backup) => backup.private);
    if (groups.length === 0 && privateBackups.length === 0 && !showPrivateArea) {
      return <p className="text-sm text-muted-foreground">No backups here yet.</p>;
    }
    return (
      <div className="space-y-8">
        {groups.map((group) => (
          <section key={group.startedBy} className="space-y-3" aria-label={group.name}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-mono text-lg">{group.name}</h3>
              {groupActions?.(group)}
            </div>
            {group.backups.map((backup) => (
              <BackupRow
                key={backup.protectionId}
                backup={backup}
                onOpen={openBackup}
                actions={backupActions?.(backup)}
              />
            ))}
          </section>
        ))}
        {showPrivateArea || privateBackups.length > 0 ? <PrivateItemsRow backups={privateBackups} onOpen={openBackup} /> : null}
      </div>
    );
  }

  const loading = tree.key !== treeKey;
  const entries = !loading && !tree.error ? tree.entries : null;
  const treeError = !loading ? tree.error : "";
  const listing = entries ? listFolder(entries, folder) : null;
  const folderEmpty = entries ? filesUnder(entries, folder).length === 0 : true;
  const segments = folder ? folder.split("/") : [];
  const actionsDisabled = loading || downloading || folderEmpty;
  const percent = progressPercent(downloadJob?.progress || null);

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={closeBackup} className="-ml-3">
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back to all backups
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="break-words font-mono text-2xl">{selected.name}</h3>
          <div className="flex items-center gap-2">
            <label htmlFor={versionId} className="text-sm text-muted-foreground">
              Version
            </label>
            <Select
              id={versionId}
              compact
              aria-label="Version"
              className="w-auto border-border bg-secondary"
              value={versionIdx}
              onChange={(e) => changeVersion(Number(e.target.value))}
            >
              {selected.versions.map((v, i) => (
                <option key={v.snapshotId} value={i}>
                  {versionLabel(v.createdAt, i)}
                </option>
              ))}
            </Select>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-large-element bg-secondary px-4 py-3 text-secondary-foreground">
        <nav aria-label="Folder path" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setFolder("")}
            aria-current={folder === "" ? "page" : undefined}
            className={folder === "" ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
          >
            All files
          </Button>
          {segments.map((segment, i) => {
            const path = segments.slice(0, i + 1).join("/");
            return (
              <span key={path} className="flex items-center gap-1">
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <Button variant="ghost" size="sm" onClick={() => setFolder(path)}>
                  {segment}
                </Button>
              </span>
            );
          })}
        </nav>
        <Button
          variant="default"
          size="sm"
          disabled={actionsDisabled}
          onClick={() => run(folder === "" ? selected.name : baseName(folder), () => downloadFolder(source, selected, version, entries, folder))}
        >
          <Download className="size-4" aria-hidden="true" />
          {folder === "" ? "Download everything" : "Download this folder"}
        </Button>
      </div>

      {downloadJob ? (
        <div
          className="space-y-2 rounded-large-element border border-border bg-secondary px-4 py-3 text-secondary-foreground"
          role="status"
          aria-live="polite"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-all">Downloading {downloadJob.label}</span>
            {percent !== null ? (
              <span className="shrink-0 font-mono text-xs">{Math.round(percent)}%</span>
            ) : null}
          </div>
          <ProgressBar
            value={percent}
            label={`Downloading ${downloadJob.label}`}
          />
          <p className="text-xs text-muted-foreground">
            {downloadJob.progress?.phase === "packing"
              ? "Packing files into a zip…"
              : "Decrypting and downloading…"}
          </p>
        </div>
      ) : null}
      {downloadError ? <InlineError>{downloadError}</InlineError> : null}

      {loading && !treeError ? (
        <div
          className="space-y-2 rounded-large-element border border-border bg-secondary px-4 py-3 text-secondary-foreground"
          role="status"
        >
          <p className="text-sm text-muted-foreground">Opening this version…</p>
          <ProgressBar label="Opening this version" />
        </div>
      ) : null}
      {treeError ? <InlineError>{treeError}</InlineError> : null}

      {listing ? (
        <div className="space-y-2">
          {listing.folders.map((f) => (
            <div key={f.path} className={ROW_CLASS}>
              <button
                type="button"
                onClick={() => setFolder(f.path)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-pill text-left"
                aria-label={`Open folder ${f.name}`}
              >
                <RowIcon icon={Folder} />
                <span className="min-w-0 space-y-1.5">
                  <span className="block break-all font-mono text-base">{f.name}</span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Chip>{f.files === 1 ? "1 file" : `${f.files} files`}</Chip>
                    <Chip>{formatSize(f.size)}</Chip>
                  </span>
                </span>
              </button>
              <Button
                variant="outline"
                size="sm"
                disabled={downloading}
                aria-label={`Download folder ${f.name}`}
                onClick={() => run(f.name, () => downloadFolder(source, selected, version, entries, f.path))}
              >
                <Download className="size-4" aria-hidden="true" />
                Download
              </Button>
            </div>
          ))}
          {listing.files.map((file) => (
            <div key={file.path} className={ROW_CLASS}>
              <div className="flex min-w-0 items-center gap-3">
                <RowIcon icon={FileIcon} />
                <div className="min-w-0 space-y-1.5">
                  <p className="break-all font-mono text-base">{baseName(file.path)}</p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Chip>{formatSize(file.size)}</Chip>
                    <Chip>{formatWhen(file.mtime)}</Chip>
                  </div>
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={downloading}
                aria-label={`Download ${baseName(file.path)}`}
                onClick={() => run(baseName(file.path), () => downloadFile(source, selected, version, file))}
              >
                <Download className="size-4" aria-hidden="true" />
                Download
              </Button>
            </div>
          ))}
          {listing.folders.length === 0 && listing.files.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing in this folder.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
