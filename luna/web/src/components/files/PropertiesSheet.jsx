import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  BookOpen,
  Box,
  CalendarPlus,
  Clock,
  Contact,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileQuestion,
  FileText,
  FileType,
  Film,
  Folder,
  FolderTree,
  HardDrive,
  Image,
  Images,
  Info,
  Link2,
  Mail,
  Map,
  NotebookPen,
  Pencil,
  RefreshCw,
  Search,
  SearchX,
  Shapes,
  Table,
  Trash2,
  Undo2,
} from "lucide-react";
import PropTypes from "prop-types";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import IconCircle from "@libreloom/ui/components/ui/IconCircle.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import IconActions from "@libreloom/ui/components/ui/IconActions.jsx";
import { InfoHint, TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import PrivateBadge from "../private/PrivateBadge.jsx";
import { apiErrorMessage, getJson, putJson } from "../../lib/api.js";
import { formatDateTime } from "../../lib/timeFormat.js";
import { useTimeFormat } from "../../hooks/useTimeFormat.jsx";
import { fileExtension, openableKind } from "../../lib/fileKinds.js";
import { fileSourceScope, useFileSource } from "../../lib/fileSource.jsx";
import {
  fmtSize,
  parentPath,
  BACKUPS_PATH,
  isBackupsPath,
  pathBasename,
  TRASH_PATH,
} from "../../lib/paths.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { splitBackupPath } from "./backupsSource.js";
import { backupKindLabel, backupStatus } from "../../lib/backupRows.js";

const DELETED_KEPT_DAYS = 30;

const TYPE_LABELS = {
  image: "Image",
  video: "Video",
  office: "Office document",
  pdf: "PDF document",
  audio: "Audio",
  ebook: "E-book",
  comic: "Comic archive",
  font: "Font",
  model: "3D model",
  notebook: "Notebook",
  geo: "Map data",
  calendar: "Calendar file",
  contact: "Contact card",
  archive: "Archive",
  csv: "Table data",
  markdown: "Markdown document",
  text: "Text file",
  diagram: "Diagram",
  form: "Form",
  whiteboard: "Whiteboard",
  mailbak: "Email backup",
};

const KIND_ICONS = {
  image: Image,
  video: Film,
  office: FileText,
  pdf: FileText,
  audio: FileAudio,
  ebook: BookOpen,
  comic: FileArchive,
  font: FileType,
  model: Box,
  notebook: NotebookPen,
  geo: Map,
  calendar: CalendarPlus,
  contact: Contact,
  archive: FileArchive,
  csv: Table,
  markdown: FileText,
  text: FileText,
  diagram: Shapes,
  form: FileText,
  whiteboard: Pencil,
  mailbak: Mail,
};

/** The hero icon matching this entry — folder, link, or a file-type glyph. */
function kindIcon(name, kind) {
  if (kind === "dir") return Folder;
  if (kind === "symlink") return Link2;
  if (kind === "other") return FileQuestion;
  return KIND_ICONS[openableKind(name)] || FileIcon;
}

/** Plain-language type for the row — "Folder", "Image (.jpg)", "File". */
function typeLabel(name, kind) {
  if (kind === "dir") return "Folder";
  if (kind === "symlink") return "Link";
  if (kind === "other") return "Special item";
  const base = TYPE_LABELS[openableKind(name)] || "File";
  const ext = fileExtension(name);
  return ext ? `${base} (.${ext})` : base;
}

/** Full timestamp for the modal — the list only had room for a short date. */
function fmtWhen(unix, use12Hour) {
  const seconds = Number(unix) || 0;
  if (seconds <= 0) return "";
  return formatDateTime(seconds * 1000, use12Hour, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function childrenLabel(children) {
  if (!children) return "";
  const parts = [];
  if (children.dirs) {
    parts.push(`${children.dirs} ${children.dirs === 1 ? "folder" : "folders"}`);
  }
  if (children.files) {
    parts.push(`${children.files} ${children.files === 1 ? "file" : "files"}`);
  }
  if (children.other) {
    parts.push(`${children.other} other ${children.other === 1 ? "item" : "items"}`);
  }
  return parts.length ? parts.join(", ") : "Nothing inside";
}

/** "Drive / folder / subfolder" — the folder this item lives in. */
function locationLabel(driveLabel, rel) {
  const segments = rel ? rel.split("/").filter(Boolean) : [];
  return [driveLabel, ...segments].join(" / ");
}

/**
 * A layered panel inside the sheet — primary surface on the secondary card.
 * @param {{ title?: string, children: import('react').ReactNode }} props
 */
function Section({ title = "", children }) {
  return (
    <section className="rounded-large-element surface-primary p-4">
      {title ? (
        <h3 className="mb-3 flex items-center gap-2 text-xs font-mono text-secondary">
          {title}
        </h3>
      ) : null}
      {children}
    </section>
  );
}

Section.propTypes = {
  title: PropTypes.string,
  children: PropTypes.node.isRequired,
};

/** Icon + label + value — one scannable fact. */
function DetailRow({ icon: Icon, label, value, mono = false }) {
  if (!value) return null;
  return (
    <div className="flex items-center gap-3 py-2 border-b border-secondary/15 last:border-b-0">
      <Icon size={ICON_SIZE.sm} className="shrink-0" aria-hidden="true" />
      <span className="shrink-0 text-xs font-mono text-secondary">
        {label}
      </span>
      <span className="ml-auto min-w-0 break-all text-right text-sm text-secondary">
        {mono ? <InlinePill>{value}</InlinePill> : value}
      </span>
    </div>
  );
}

DetailRow.propTypes = {
  icon: PropTypes.elementType.isRequired,
  label: PropTypes.string.isRequired,
  value: PropTypes.node,
  mono: PropTypes.bool,
};

/**
 * @typedef {{
 *   excluded?: boolean,
 *   inherited?: boolean,
 *   photos_excluded?: boolean,
 *   photos_inherited?: boolean,
 *   all_excluded?: boolean,
 *   all_inherited?: boolean,
 * }} FolderExclusionState
 */

/**
 * Keeps a folder, and everything inside it, out of Photos or Search.
 * Luna stores these as hidden `.nomedia`
 * and `.noindex` files in the folder, so they survive a move to another drive.
 */
function FolderExclusionRows({ driveId, path }) {
  const inheritedId = useId();
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const key = ["folder-exclusions", driveId, path];
  const state = useQuery({
    queryKey: key,
    queryFn: () =>
      /** @type {Promise<FolderExclusionState>} */ (
        getJson(`/api/v1/drives/${driveId}/files/photos-excluded?path=${encodeURIComponent(path)}`)
      ),
  });
  const change = useMutation({
    /** @param {{ excluded: boolean, scope: "photos" | "search" }} vars */
    mutationFn: ({ excluded, scope }) =>
      putJson(`/api/v1/drives/${driveId}/files/photos-excluded`, { path, excluded, scope }),
    onSuccess: (data, { excluded, scope }) => {
      /** @type {FolderExclusionState & { ok?: boolean }} */
      const result = data || {};
      queryClient.setQueryData(key, (/** @type {FolderExclusionState | undefined} */ old) => {
        const photosExcluded = result.photos_excluded ?? (scope === "photos" ? excluded : Boolean(old?.photos_excluded));
        const photosInherited = result.photos_inherited ?? Boolean(old?.photos_inherited);
        const allExcluded = result.all_excluded ?? (scope === "search" ? excluded : Boolean(old?.all_excluded));
        const allInherited = result.all_inherited ?? Boolean(old?.all_inherited);
        return {
          ...old,
          excluded: photosExcluded,
          inherited: photosInherited && !photosExcluded,
          photos_excluded: photosExcluded,
          photos_inherited: photosInherited,
          all_excluded: allExcluded,
          all_inherited: allInherited,
        };
      });
      queryClient.invalidateQueries({
        predicate: (q) => {
          const key = String(q.queryKey[0]);
          return scope === "search" ? key === "search" : key.startsWith("photos");
        },
      });
      const place = scope === "search" ? "Search" : "Photos";
      const message = excluded ? `Excluded from ${place}` : `Included in ${place}`;
      addToast({ type: "success", message });
    },
  });
  if (state.isError || state.isLoading) return null;
  const data = /** @type {FolderExclusionState} */ (state.data || {});
  const photosOwn = Boolean(data.photos_excluded);
  const photosInherited = Boolean(data.photos_inherited);
  const allOwn = Boolean(data.all_excluded);
  const allInherited = Boolean(data.all_inherited);
  const photosOut = photosOwn || photosInherited;
  const allOut = allOwn || allInherited;
  const pending = change.isPending;
  return (
    <Section title="Exclude content from">
      <div className="flex gap-2">
        <ExclusionTile
          iconOff={Images}
          iconOn={EyeOff}
          label="Photos"
          ariaLabel="Exclude contents from Photos"
          checked={photosOut}
          onChange={(next) => change.mutate({ excluded: next, scope: "photos" })}
          disabled={pending || photosInherited}
          describedBy={photosInherited ? `${inheritedId}-photos` : undefined}
        />
        <ExclusionTile
          iconOff={Search}
          iconOn={SearchX}
          label="Search"
          ariaLabel="Exclude contents from Search"
          checked={allOut}
          onChange={(next) => change.mutate({ excluded: next, scope: "search" })}
          disabled={pending || allInherited}
          describedBy={allInherited ? `${inheritedId}-search` : undefined}
        />
      </div>
      {photosInherited || allInherited ? (
        <div className="mt-2 space-y-1 text-xs text-secondary">
          {photosInherited ? (
            <p id={`${inheritedId}-photos`}>A folder above is excluded from Photos.</p>
          ) : null}
          {allInherited ? (
            <p id={`${inheritedId}-search`}>A folder above is excluded from Search.</p>
          ) : null}
        </div>
      ) : null}
      {change.isError ? (
        <PageNotice variant="error" className="mt-2">
          {apiErrorMessage(change.error, "Luna couldn't change this folder. Try again.")}
        </PageNotice>
      ) : null}
    </Section>
  );
}

/**
 * One exclusion tile — state icon and label beside the switch, on an inset panel.
 * The two glyphs share one slot and cross-fade like CopyGlyph, so nothing moves.
 */
function ExclusionTile({
  iconOff: IconOff,
  iconOn: IconOn,
  label,
  ariaLabel,
  checked,
  onChange,
  disabled,
  describedBy,
}) {
  return (
    <div className="flex flex-1 items-center gap-2 rounded-large-element surface-secondary px-3 py-2">
      <span
        className="relative inline-flex size-4 shrink-0 items-center justify-center"
        aria-hidden="true"
      >
        <IconOff
          size={ICON_SIZE.md}
          className={checked ? "m-tick absolute scale-50 opacity-0" : "m-tick absolute scale-100 opacity-100"}
        />
        <IconOn
          size={ICON_SIZE.md}
          className="m-check absolute"
          data-checked={checked ? "true" : "false"}
        />
      </span>
      <Toggle
        surface="secondary"
        className="flex-1"
        label={label}
        labelClassName="text-xs"
        ariaLabel={ariaLabel}
        describedBy={describedBy}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
      />
    </div>
  );
}

ExclusionTile.propTypes = {
  iconOff: PropTypes.elementType.isRequired,
  iconOn: PropTypes.elementType.isRequired,
  label: PropTypes.string.isRequired,
  ariaLabel: PropTypes.string.isRequired,
  checked: PropTypes.bool.isRequired,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  describedBy: PropTypes.string,
};

FolderExclusionRows.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
};

/** One mini-stat inside the totals grid — inverted layer for depth. */
function MiniStat({ icon: Icon, value, label }) {
  return (
    <div className="flex flex-1 flex-col items-center gap-1 rounded-large-element surface-secondary px-2 py-3">
      <Icon size={ICON_SIZE.sm} aria-hidden="true" />
      <span className="font-mono text-lg leading-none text-primary">{value}</span>
      <span className="text-[11px] font-mono text-primary">{label}</span>
    </div>
  );
}

MiniStat.propTypes = {
  icon: PropTypes.elementType.isRequired,
  value: PropTypes.oneOfType([PropTypes.number, PropTypes.string]).isRequired,
  label: PropTypes.string.isRequired,
};

/**
 * The trash root isn't a folder anyone made — explain what it holds instead
 * of listing folder facts. Totals come back for admins only and span every
 * user's deleted items, so the sheet shows the size, not item counts that
 * wouldn't match the list.
 *
 * @param {{ driveLabel: string, totals: { bytes: number, dirs: number, files: number, other?: number, complete?: boolean } | null }} props
 */
function TrashDetails({ driveLabel, totals }) {
  const complete = totals?.complete !== false;
  const empty = complete && totals && !totals.dirs && !totals.files && !totals.other;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <IconCircle icon={Trash2} size="lg" variant="default" className="shrink-0" />
        <p className="min-w-0 text-sm text-primary">
          Files and folders deleted from {driveLabel}. They stay here until
          someone restores them or deletes them for good.
        </p>
      </div>

      {totals ? (
        <Section>
          <div className="flex items-center gap-2 text-xs font-mono text-secondary">
            <HardDrive size={ICON_SIZE.sm} aria-hidden="true" />
            {empty ? "Inside" : "Taking up"}
          </div>
          {empty ? (
            <p className="mt-1 text-sm text-secondary">The trash is empty.</p>
          ) : (
            <>
              <p className="mt-1 font-mono text-3xl leading-none text-secondary">
                {complete ? fmtSize(totals.bytes) : `≥ ${fmtSize(totals.bytes)}`}
              </p>
              <p className="mt-2 text-xs text-secondary">
                Counts everyone&apos;s deleted items on {driveLabel}.
              </p>
            </>
          )}
        </Section>
      ) : null}

      <Section title="Details">
        <DetailRow icon={HardDrive} label="Drive" value={driveLabel} mono />
        <DetailRow icon={Eye} label="You see" value="Items deleted from places you can change" />
        <DetailRow icon={Undo2} label="Restore" value="Puts an item back where it was" />
      </Section>
    </div>
  );
}

TrashDetails.propTypes = {
  driveLabel: PropTypes.string.isRequired,
  totals: PropTypes.object,
};

/** @param {{ label: string, onClick: () => void, surface?: "primary" | "secondary" }} props */
export function PropertiesButton({ label, onClick, surface = "secondary" }) {
  // Every file row carries one, so it is the light icon button (W4/W6).
  return (
    <IconActions
      surface={surface}
      iconSize={ICON_SIZE.sm}
      actions={[{ key: "properties", label: "Properties", aria: `Properties for ${label}`, icon: Info, run: onClick }]}
    />
  );
}

PropertiesButton.propTypes = {
  label: PropTypes.string.isRequired,
  onClick: PropTypes.func.isRequired,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};

/**
 * Details for one file or folder, fetched fresh each time it opens.
 *
 * @param {{
 *   open?: boolean,
 *   onClose: () => void,
 *   driveId: string,
 *   driveLabel?: string,
 *   path: string,
 *   parent?: string,
 *   entry?: { name?: string, kind?: string, size?: number, modified?: number, hidden?: boolean, saving?: boolean, private?: boolean } | null,
 *   inTrash?: boolean,
 * }} props
 */
function FilePropertiesSheet({
  open = true,
  onClose,
  driveId,
  driveLabel = "Drive",
  path,
  parent = "",
  entry = null,
  inTrash = false,
}) {
  const source = useFileSource();
  const { use12HourTime } = useTimeFormat();
  const stat = useQuery({
    queryKey: ["file-stat", fileSourceScope(source, driveId), path],
    queryFn: () => /** @type {Promise<import("./FileBrowser.jsx").FileStat>} */ (source.stat(driveId, path)),
    enabled: open && Boolean(driveId),
  });

  /** @type {import("./FileBrowser.jsx").FileStat | null} */
  const data = stat.data && !Array.isArray(stat.data) ? stat.data : null;
  const name = data?.name || entry?.name || pathBasename(path) || driveLabel;
  const kind = data?.kind || entry?.kind || "file";
  const HeroIcon = kindIcon(name, kind);
  const trashedParent = data?.trashed_from ? parentPath(data.trashed_from) : null;
  const location = inTrash
    ? `Trash on ${driveLabel}`
    : locationLabel(driveLabel, parent);
  const typeText = typeLabel(name, kind);
  const saving = Boolean(data?.saving ?? entry?.saving);
  const hidden = Boolean(data?.hidden ?? entry?.hidden);
  const modified = data?.modified ?? entry?.modified;
  const totals = kind === "dir" && data?.totals ? data.totals : null;
  const totalsComplete = totals?.complete !== false;
  const emptyFolder = totalsComplete && totals && !totals.dirs && !totals.files && !totals.other;
  // Trash is read-only, not unreadable — downloads stay on; "other" (fifo,
  // socket…) has nothing to fetch.
  const canDownload = kind !== "other";
  const trashRoot = path === TRASH_PATH;

  // Closed sheets stay mounted (the parent keeps one for its whole life) but
  // nobody can see them. ModalCard builds its children eagerly, so skipping the
  // body here keeps every folder change in the list behind from rebuilding the
  // whole details sheet. The exit still plays: the parent clears `open` only
  // after ModalCard has finished closing.
  if (!open) {
    return <ModalCard open={false} onClose={onClose} />;
  }

  return (
    <ModalCard
      open={open}
      onClose={onClose}
      loading={stat.isLoading}
      title={<span className="break-all">{trashRoot ? "Trash" : name}</span>}
    >
      {stat.isError ? (
        <>
          <PageNotice variant="error" className="mb-3">
            {apiErrorMessage(stat.error, "Couldn't load the details. Try again.")}
          </PageNotice>
          <Button variant="outline" surface="secondary" size="sm" onClick={() => stat.refetch()}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Try again
          </Button>
        </>
      ) : trashRoot ? (
        <TrashDetails driveLabel={driveLabel} totals={totals} />
      ) : (
        <div className="space-y-3">
          {/* Identity: type glyph + the pills that describe it at a glance. */}
          <div className="flex items-center gap-3">
            <IconCircle icon={HeroIcon} size="lg" variant="default" className="shrink-0" />
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <Pill variant="accent" className="max-w-full">
                <span className="truncate">{typeText}</span>
              </Pill>
              {(data?.private ?? entry?.private) ? (
                <Pill variant="muted">
                  <PrivateBadge size={ICON_SIZE.xs} />
                  Private
                </Pill>
              ) : null}
              {data ? (
                <Pill variant={data.writable ? "success" : "muted"}>
                  {data.writable ? (
                    <>
                      <Pencil size={ICON_SIZE.xs} aria-hidden="true" />
                      <TermHint content={inTrash ? "You can restore this item." : "You can rename, move, or delete this item."}>
                        View and change
                      </TermHint>
                    </>
                  ) : (
                    <>
                      <Eye size={ICON_SIZE.xs} aria-hidden="true" />
                      <TermHint content="You can open this item, but not change it.">
                        View only
                      </TermHint>
                    </>
                  )}
                </Pill>
              ) : null}
              {inTrash ? (
                <Pill variant="warning">
                  <Trash2 size={ICON_SIZE.xs} aria-hidden="true" />
                  In trash
                </Pill>
              ) : null}
              {hidden ? (
                <Pill variant="warning">
                  <EyeOff size={ICON_SIZE.xs} aria-hidden="true" />
                  <TermHint content="Its name starts with a dot. The file list shows it only when you choose Show hidden files.">
                    Hidden
                  </TermHint>
                </Pill>
              ) : null}
              {saving ? (
                <Pill variant="info">
                  <Clock size={ICON_SIZE.xs} aria-hidden="true" />
                  Still saving
                </Pill>
              ) : null}
            </div>
          </div>

          {/* The headline number: size for files, everything-inside for folders. */}
          {kind === "file" && data ? (
            <Section>
              <div className="flex items-center gap-2 text-xs font-mono text-secondary">
                <HardDrive size={ICON_SIZE.sm} aria-hidden="true" />
                Size
              </div>
              <p className="mt-1 font-mono text-3xl leading-none text-secondary">
                {fmtSize(data.size)}
              </p>
              <p className="mt-2 text-xs text-secondary">
                {Number(data.size || 0).toLocaleString()} bytes
              </p>
            </Section>
          ) : null}

          {kind === "dir" && data ? (
            <Section>
              {totals ? (
                <>
                  <div className="flex items-center gap-2 text-xs font-mono text-secondary">
                    <HardDrive size={ICON_SIZE.sm} aria-hidden="true" />
                    {emptyFolder || !totalsComplete ? "Inside" : "Total size"}
                  </div>
                  {emptyFolder ? (
                    <p className="mt-1 text-sm text-secondary">
                      This folder is empty.
                    </p>
                  ) : (
                    <>
                      <p className="mt-1 font-mono text-3xl leading-none text-secondary">
                        {totalsComplete ? fmtSize(totals.bytes) : `≥ ${fmtSize(totals.bytes)}`}
                      </p>
                      <p className="mt-2 text-xs text-secondary">
                        {totalsComplete
                          ? `${Number(totals.bytes).toLocaleString()} bytes altogether`
                          : `At least ${Number(totals.bytes).toLocaleString()} bytes. Luna stopped counting before the end.`}
                      </p>
                      <div className="mt-3 flex gap-2">
                        <MiniStat
                          icon={Folder}
                          value={totalsComplete ? totals.dirs : `${totals.dirs}+`}
                          label={totals.dirs === 1 && totalsComplete ? "folder" : "folders"}
                        />
                        <MiniStat
                          icon={FileIcon}
                          value={totalsComplete ? totals.files : `${totals.files}+`}
                          label={totals.files === 1 && totalsComplete ? "file" : "files"}
                        />
                        {totals.other ? (
                          <MiniStat
                            icon={Link2}
                            value={totalsComplete ? totals.other : `${totals.other}+`}
                            label={totals.other === 1 && totalsComplete ? "other item" : "other items"}
                          />
                        ) : null}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="flex items-center gap-2 text-xs font-mono text-secondary">
                    <Shapes size={ICON_SIZE.sm} aria-hidden="true" />
                    Inside
                  </div>
                  {data.children && (data.children.dirs || data.children.files || data.children.other) ? (
                    <p className="mt-1 text-sm text-secondary">{childrenLabel(data.children)}</p>
                  ) : (
                    <p className="mt-1 text-sm text-secondary">
                      This folder is empty.
                    </p>
                  )}
                </>
              )}
            </Section>
          ) : null}

          {/* Where it is and what it is. */}
          <Section title="Details">
            <DetailRow icon={Shapes} label="Type" value={typeText} mono />
            <DetailRow icon={FolderTree} label="Location" value={location} mono />
            {inTrash && data?.trashed_from ? (
              <DetailRow
                icon={Undo2}
                label="Was in"
                value={locationLabel(driveLabel, trashedParent || "")}
                mono
              />
            ) : null}
            {data?.link_target ? (
              <DetailRow icon={Link2} label="Links to" value={data.link_target} mono />
            ) : null}
          </Section>

          {/* Timeline facts. */}
          <Section title="Activity">
            <DetailRow icon={Clock} label="Last changed" value={fmtWhen(modified, use12HourTime)} mono />
            {data?.created ? (
              <DetailRow icon={CalendarPlus} label="Added" value={fmtWhen(data.created, use12HourTime)} mono />
            ) : null}
          </Section>

          {kind === "dir" && data?.writable && !inTrash && source.kind !== "share" ? (
            <FolderExclusionRows driveId={driveId} path={path} />
          ) : null}

          {canDownload ? (
            <Button variant="outline" surface="secondary" size="sm" asChild>
              <a href={source.downloadHref(driveId, path)}>
                <Download size={ICON_SIZE.sm} aria-hidden="true" />
                Download
              </a>
            </Button>
          ) : null}
        </div>
      )}
    </ModalCard>
  );
}

/**
 * Details for a backup, or for something kept inside one. Everything comes from the backup's own
 * record: nothing here is a live file, so there is no access or hidden-file information to show.
 */
function BackupPropertiesSheet({ open = true, onClose, driveId, driveLabel = "Drive", path, entry = null }) {
  const source = useFileSource();
  const { use12HourTime } = useTimeFormat();
  const backup = entry?.backup || null;
  const { id, sub } = splitBackupPath(path === BACKUPS_PATH ? "" : path.slice(BACKUPS_PATH.length + 1));
  const isBackup = !sub;
  const kind = entry?.kind || "dir";
  const name = isBackup ? backup?.source_name || id : pathBasename(sub);
  const original = backup
    ? locationLabel(backup.source_drive_name, [backup.source_path, sub].filter(Boolean).join("/"))
    : "";
  const insideLabel = locationLabel(`Backups on ${driveLabel}`, [backup?.source_name || id, parentPath(sub) || ""].filter(Boolean).join("/"));
  const deleted = Boolean(entry?.deleted);
  const keptUntil = deleted && entry?.deleted_at ? Number(entry.deleted_at) + DELETED_KEPT_DAYS * 24 * 60 * 60 : 0;
  const size = Number(entry?.size);
  const HeroIcon = isBackup ? Archive : kindIcon(name, kind);

  const health = isBackup && backup ? backupStatus({ ...backup, kind: "drive" }) : null;

  // Same as the live sheet: a closed one renders nothing but "not present".
  if (!open) {
    return <ModalCard open={false} onClose={onClose} />;
  }

  return (
    <ModalCard open={open} onClose={onClose} title={<span className="break-all">{name}</span>}>
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <IconCircle icon={HeroIcon} size="lg" variant="default" className="shrink-0" />
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Pill variant="accent" className="max-w-full">
              <span className="truncate">{isBackup ? backupKindLabel({ source_path: backup?.source_path }) : typeLabel(name, kind)}</span>
            </Pill>
            {health ? (
              <span className="inline-flex items-center gap-1.5">
                <Pill variant={health.variant}>{health.label}</Pill>
                {health.hint ? (
                  <InfoHint content={health.hint} label="Why this backup is paused" />
                ) : null}
              </span>
            ) : null}
            {deleted ? (
              <Pill variant="warning">
                <Trash2 size={ICON_SIZE.xs} aria-hidden="true" />
                Deleted from the original
              </Pill>
            ) : null}
          </div>
        </div>

        {isBackup && backup?.stop_reason ? <PageNotice variant="warning">{backup.stop_reason}</PageNotice> : null}

        {(isBackup || kind === "file") && Number.isFinite(size) && entry?.size != null ? (
          <Section>
            <div className="flex items-center gap-2 text-xs font-mono text-secondary">
              <HardDrive size={ICON_SIZE.sm} aria-hidden="true" />
              {isBackup ? "Latest copy" : "Size"}
            </div>
            <p className="mt-1 font-mono text-3xl leading-none text-secondary">{fmtSize(size)}</p>
            <p className="mt-2 text-xs text-secondary">
              {isBackup
                ? "Size of the newest copy. Earlier versions of changed files aren't counted."
                : `${size.toLocaleString()} bytes`}
            </p>
          </Section>
        ) : null}

        <Section title="Details">
          <DetailRow icon={FolderTree} label={isBackup ? "Kept on" : "In backup"} value={isBackup ? `Backups on ${driveLabel}` : insideLabel} mono />
          <DetailRow icon={Undo2} label={isBackup ? "Backed up from" : "Original place"} value={original} mono />
        </Section>

        <Section title="Activity">
          {isBackup ? (
            <DetailRow
              icon={Clock}
              label="Last copy"
              value={backup?.last_ok_at > 0 ? fmtWhen(backup.last_ok_at, use12HourTime) : "No copy finished yet"}
              mono
            />
          ) : (
            <DetailRow icon={Clock} label="Last changed" value={fmtWhen(entry?.modified, use12HourTime)} mono />
          )}
          {deleted ? (
            <DetailRow icon={Trash2} label="Deleted" value={fmtWhen(entry?.deleted_at, use12HourTime)} mono />
          ) : null}
          {keptUntil ? (
            <DetailRow icon={CalendarPlus} label="Kept until" value={fmtWhen(keptUntil, use12HourTime)} mono />
          ) : null}
        </Section>

        {!isBackup ? (
          <Button variant="outline" surface="secondary" size="sm" asChild>
            <a href={source.downloadHref(driveId, path)}>
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download
            </a>
          </Button>
        ) : null}
      </div>
    </ModalCard>
  );
}

/** Backups and what's inside them have their own details; everything else is a live file or folder. */
export default function PropertiesSheet(props) {
  return isBackupsPath(props.path) ? <BackupPropertiesSheet {...props} /> : <FilePropertiesSheet {...props} />;
}

PropertiesSheet.propTypes = {
  open: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  driveId: PropTypes.string.isRequired,
  driveLabel: PropTypes.string,
  path: PropTypes.string.isRequired,
  parent: PropTypes.string,
  entry: PropTypes.object,
  inTrash: PropTypes.bool,
};
