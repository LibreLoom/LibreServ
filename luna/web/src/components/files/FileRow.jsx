import { memo, useMemo, useRef } from "react";
import { Link } from "react-router-dom";
import {
  Copy,
  Download,
  File as FileIcon,
  Folder,
  FolderInput,
  Info,
  Pencil,
  Trash2,
} from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import RowActionMenu from "@libreloom/ui/components/ui/RowActionMenu.jsx";
import AnimatedCheckbox from "@libreloom/ui/components/ui/AnimatedCheckbox.jsx";
import IconActions from "@libreloom/ui/components/ui/IconActions.jsx";
import { pressSurfaceProps } from "@libreloom/ui/motion/rowPress.js";
import { iconImageElement } from "@libreloom/ui/components/ui/IconImage.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useFileSource } from "../../lib/fileSource.jsx";
import { CAP, canSeeLinks } from "../../lib/access.js";
import { openableKind, isFormFile, isLightboxMedia } from "../../lib/fileKinds.js";
import FormResponseBadge from "./forms/FormResponseBadge.jsx";
import PrivateBadge from "../private/PrivateBadge.jsx";
import BackupNotes from "../protect/BackupNotes.jsx";
import { backupStatus, backupWaitingReason } from "../../lib/backupRows.js";
import { canOpenRow, displayNameOf, forwardRowClick, isRowOpenTarget } from "./fileRowUtils.js";
import { warmTextEditor } from "./editorWarm.js";

/** Static surface classes per backdrop, worked out once instead of per row render. */
const SURFACE_STYLES = {
  primary: {
    fg: "text-secondary",
    card: "surface-primary",
    // color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
    stripe: "bg-[color-mix(in_oklab,var(--primary)_92%,var(--secondary))]",
    selected: "bg-[color-mix(in_oklab,currentColor_14%,var(--primary))]",
    selectedStriped: "bg-[color-mix(in_oklab,currentColor_14%,color-mix(in_oklab,var(--primary)_92%,var(--secondary)))]",
    link: "flex items-center gap-2 min-w-0 text-secondary group-hover/open:underline",
    button: "flex items-center gap-2 min-w-0 text-left text-secondary group-hover/open:underline",
    plain: "flex items-center gap-2 min-w-0 text-secondary",
  },
  secondary: {
    fg: "text-primary",
    card: "surface-secondary",
    // color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
    stripe: "bg-[color-mix(in_oklab,var(--secondary)_92%,var(--primary))]",
    selected: "bg-[color-mix(in_oklab,currentColor_14%,var(--secondary))]",
    selectedStriped: "bg-[color-mix(in_oklab,currentColor_14%,color-mix(in_oklab,var(--secondary)_92%,var(--primary)))]",
    link: "flex items-center gap-2 min-w-0 text-primary group-hover/open:underline",
    button: "flex items-center gap-2 min-w-0 text-left text-primary group-hover/open:underline",
    plain: "flex items-center gap-2 min-w-0 text-primary",
  },
};

/** A row's classes depend on a small fixed set of booleans; cache the joined string. */
const ROW_CLASS_CACHE = new Map();
function rowClassName(surface, dense, striped, isSelected, isDrop, isLast, pressable, canDragRow) {
  const key = (surface === "primary" ? 1 : 0)
    | (dense ? 2 : 0)
    | (striped ? 4 : 0)
    | (isSelected ? 8 : 0)
    | (isDrop ? 16 : 0)
    | (isLast ? 32 : 0)
    | (pressable ? 64 : 0)
    | (canDragRow ? 128 : 0);
  const cached = ROW_CLASS_CACHE.get(key);
  if (cached !== undefined) return cached;
  const tone = surface === "primary" ? SURFACE_STYLES.primary : SURFACE_STYLES.secondary;
  const background = isDrop ? "bg-current/10" : isSelected
    ? (striped ? tone.selectedStriped : tone.selected)
    : striped ? tone.stripe : tone.card;
  const outline = isDrop
    ? "ring-2 ring-accent ring-inset border-b border-transparent last:rounded-b-large-element"
    : `border-b ${isLast ? "border-transparent" : "border-primary/15 last:border-transparent"} last:rounded-b-large-element`;
  const classes = [
    "flex items-center gap-2 px-3",
    dense ? "py-2 min-h-11" : "py-2.5 min-h-12",
    // The stripe IS the row's background — the only place it
    // may ever paint. Selection and drop-target states own the
    // whole row color, so the stripe is omitted there rather
    // than stacked under them (two bg-* utilities resolve by
    // stylesheet order, not class order). bg-clip-padding keeps
    // the fill out of the border box, so the translucent
    // divider always blends over the card behind it instead of
    // being tinted by the stripe/selection color.
    `bg-clip-padding ${background} ${tone.fg}`,
    // One outline: the drop ring replaces the row separator
    // (border-b kept transparent so the row height doesn't
    // shift). The last row always rounds to hug the card's
    // bottom edge — same geometry whether or not it's the
    // drop target.
    // Every row, the last included, keeps its 1px bottom border (the last
    // one's is transparent), so all rows are exactly one height and the
    // list's total never jumps when the last row is measured.
    outline,
    // `last:` can't see the real last row while the list window has a
    // spacer after it, so the flag says it explicitly.
    isLast ? "rounded-b-large-element" : "",
    "m-state",
    // Press shrinks the row in place, the same 0.99 a table row uses; a
    // row that opens nothing (a plain label) does not answer a press.
    // A press that lands on one of the row's own controls answers on
    // that control instead: `data-press-surface` in rowPress.js.
    pressable ? "m-press-row" : "",
    canDragRow ? "cursor-grab active:cursor-grabbing select-none" : pressable ? "cursor-pointer" : "",
  ].filter(Boolean).join(" ");
  ROW_CLASS_CACHE.set(key, classes);
  return classes;
}

/**
 * One file or folder row. Memoized: a row only re-renders when its own entry,
 * selection, or drop state changes, so selecting one row in a folder of
 * thousands no longer re-renders the rest. Every callback goes through `api`,
 * which FileBrowser keeps referentially stable and always points at the latest
 * handlers.
 */
function FileRow({
  entry,
  path,
  fullPath,
  striped,
  isSelected,
  isDrop,
  isPicker,
  pickerMode,
  pickSelected,
  pickBlocked = false,
  multiSelect,
  linkNavigation,
  canOpenFile = true,
  // False for callback-only file rows (Backups versions), which the link's
  // URL would otherwise open in the viewer as well.
  fileOpensViewer = true,
  canDragRow,
  dropEnabled,
  trashView,
  driveId,
  surface,
  dense,
  isSmUp,
  hasShare,
  hasCopy,
  hasMove,
  hasRename,
  hasDelete,
  enableDownload,
  renderRowActions,
  renderRowSheetActions = undefined,
  folderHref,
  fileHref,
  iconColor = null,
  api,
  isLast = false,
  measureRef = undefined,
  dataIndex = undefined,
  setSize = undefined,
}) {
  const source = useFileSource();
  const displayName = displayNameOf(entry);
  const ctx = useMemo(
    () => ({ entry, path, fullPath, displayName }),
    [entry, path, fullPath, displayName],
  );

  const tone = surface === "primary" ? SURFACE_STYLES.primary : SURFACE_STYLES.secondary;
  const fg = tone.fg;

  const openable = canOpenFile && canOpenRow(entry, displayName, trashView);
  const isDir = entry.kind === "dir";
  const rowOpens = isDir || openable;
  const canPick = isPicker && (
    pickerMode === "any"
    || (pickerMode === "folder" && isDir)
    || (pickerMode === "file" && !isDir)
  );
  const pickRow = canPick && !pickBlocked && !api.isTrash(fullPath);
  const filePicksInRow = isPicker && !isDir && pickRow;
  // A text-ish file will open in the CodeMirror editor; fetch that chunk as
  // soon as the pointer says this row is the likely target.
  const warmsEditor = !isDir && openable
    && ["text", "markdown", "csv", "notebook", "calendar", "contact", "geo"].includes(openableKind(entry.name));
  const showFormBadge = !isPicker && !trashView
    && (!source.guest || ((source.capsBits ?? 0) & CAP.VIEW) !== 0)
    && entry.kind === "file" && isFormFile(entry.name);

  const dropProps = isDir && dropEnabled
    ? {
      onDragOver: (e) => api.folderDragOver(fullPath, e),
      onDragLeave: (e) => api.folderDragLeave(fullPath, e),
      onDrop: (e) => api.folderDrop(fullPath, e),
    }
    : {};

  // One action list for both sizes: icon buttons in the row on wide screens,
  // labeled rows in the phone sheet. `aria` is the icon's accessible name,
  // which is not always the sheet's label. Built only by the branch that
  // renders the actions: the explorer supplies its own action row on wide
  // screens, and building these per row there was pure garbage (W4/W5/W6).
  const canShareRow = hasShare && canSeeLinks(entry.caps || "");
  const canDownload = enableDownload && (entry.kind === "file" || isDir);

  function makePropertiesAction() {
    // The row draws Properties in the same icon row as the rest, so the folder
    // does not mount a second IconActions for every row (W4). It stays out of
    // the row's own action list (`rowHidden`) but remains in the phone sheet.
    return {
      key: "properties",
      label: "Properties",
      aria: `Properties for ${displayName}`,
      icon: Info,
      rowHidden: true,
      run: () => api.openProperties(ctx),
    };
  }

  function buildActions() {
    const actions = [];
    // Per-entry: anyone who can read the entry gets the Sharing button (it
    // shows the item's links; the sheet gates every change). Entries without
    // stamped caps fail closed.
    if (canShareRow) {
      actions.push({
        key: "share",
        label: "Sharing",
        aria: `Sharing for ${displayName}`,
        icon: Share,
        // The row has always spelled this one out; the sheet says the same word.
        text: true,
        run: () => api.share(ctx),
      });
    }
    if (hasCopy) {
      actions.push({
        key: "copy",
        label: "Copy",
        aria: `Copy ${displayName}`,
        icon: Copy,
        run: () => api.copy([fullPath]),
      });
    }
    if (hasMove) {
      actions.push({
        key: "move",
        label: "Move",
        aria: `Move ${displayName}`,
        icon: FolderInput,
        run: () => api.move([fullPath]),
      });
    }
    if (hasRename) {
      actions.push({
        key: "rename",
        label: "Rename",
        aria: `Rename ${displayName}`,
        icon: Pencil,
        run: () => api.rename(ctx),
      });
    }
    if (canDownload) {
      const href = source.downloadHref(driveId, fullPath, entry.kind);
      actions.push({
        key: "download",
        label: "Download",
        aria: `Download ${displayName}`,
        icon: Download,
        href,
        run: () => window.location.assign(href),
      });
    }
    actions.push(makePropertiesAction());
    if (hasDelete) {
      actions.push({
        key: "delete",
        label: "Move to trash",
        aria: `Move ${displayName} to trash`,
        icon: Trash2,
        danger: true,
        run: () => api.remove([fullPath]),
      });
    }
    return actions;
  }

  function renderActions() {
    // Phones get one three-dot button that opens every action, as in search
    // results. This must come before renderRowActions: the explorer supplies
    // its own action row, and on a phone that row is a wall of buttons that
    // squeezes the file name down to nothing.
    if (!isSmUp && !isPicker) {
      return (
        <RowActionMenu
          // Long folders recycle row elements (VirtualRowWindow): a sheet left
          // open must not carry over to the next file that takes this row.
          key={fullPath}
          label={displayName}
          actions={buildActions()}
          renderSheet={renderRowSheetActions ? (close) => renderRowSheetActions(ctx, close) : undefined}
          surface={surface}
        />
      );
    }

    // The explorer supplies its own action row; hand it Properties so the
    // whole row is one icon group instead of a second IconActions beside it.
    if (renderRowActions) {
      return renderRowActions(ctx, !isPicker && isSmUp ? [makePropertiesAction()] : []);
    }
    if (isPicker) {
      if (!pickRow) return null;
      return (
        <div onClick={(event) => event.stopPropagation()}>
          <AnimatedCheckbox
            checked={pickSelected}
            onChange={() => api.select(ctx)}
            aria-label={pickSelected ? `Selected ${displayName}` : `Select ${displayName}`}
            surface={surface}
          />
        </div>
      );
    }

    const actions = buildActions();
    const rowActions = actions.filter((action) => !action.rowHidden);
    if (!rowActions.length) return null;
    const share = rowActions.find((action) => action.text);
    // Plain icon buttons with one shared tooltip: every row carries these,
    // and a Button plus a Tooltip each made rows slow to mount (W4/W6).
    // Properties rides in the same group on wide screens.
    const icons = rowActions.filter((action) => !action.text);
    if (!isPicker && isSmUp) {
      const properties = actions.find((action) => action.rowHidden);
      if (properties) icons.push(properties);
    }
    return (
      <div className="flex items-center gap-0.5 flex-wrap justify-end">
        {share ? (
          <Button
            variant="ghost"
            surface={surface}
            size="sm"
            // Its word never changes, so it skips the resize probe.
            smoothResize={false}
            aria-label={share.aria}
            onClick={share.run}
          >
            <Share size={ICON_SIZE.sm} aria-hidden="true" />
            {share.label}
          </Button>
        ) : null}
        {icons.length ? <IconActions actions={icons} surface={surface} color={iconColor} /> : null}
      </div>
    );
  }

  const backup = entry.backupRoot ? { ...entry.backup, kind: "drive" } : null;
  const backupHealth = backup ? backupStatus(backup) : null;
  const waiting = backupHealth?.label === "Waiting" ? backupWaitingReason(backup) : null;
  const Icon = isDir ? Folder : FileIcon;
  const label = (
    <>
      {iconImageElement(Icon, { size: 16, color: iconColor, className: "shrink-0" })}
      <span className="font-mono text-sm truncate">{displayName}</span>
    </>
  );
  // The name control owns every way to open a row: a router link for folders,
  // the viewer for files, and the haptic and prefetch that go with them. A
  // click on the rest of the row delegates to it instead of repeating that
  // logic, so keyboard and pointer paths stay identical.
  const nameRef = useRef(null);
  function handleRowClick(event) {
    forwardRowClick(event, nameRef.current);
  }

  // Folders warm their listing before the click: mouse hover anywhere on the
  // row waits a beat, while immediate press/focus prefetch stays scoped to the
  // name control and eligible empty-row presses (not checkboxes, actions, or
  // portaled sheets).
  const rowPrefetchProps = isDir
    ? {
      onPointerEnter: (e) => {
        if (e.pointerType === "mouse" && e.currentTarget.contains(/** @type {Node|null} */ (e.target))) {
          api.prefetchFolder(fullPath);
        }
      },
      onPointerLeave: (e) => {
        if (e.currentTarget.contains(/** @type {Node|null} */ (e.target))) {
          api.cancelPrefetch();
        }
      },
      onPointerDown: (e) => {
        if (isRowOpenTarget(e)) api.prefetchFolder(fullPath, true);
      },
    }
    : warmsEditor
      ? {
        onPointerEnter: (e) => {
          if (e.currentTarget.contains(/** @type {Node|null} */ (e.target))) {
            warmTextEditor();
          }
        },
      }
      : {};
  const namePrefetchProps = isDir
    ? {
      onPointerDown: () => api.prefetchFolder(fullPath, true),
      onFocus: () => api.prefetchFolder(fullPath, true),
    }
    : warmsEditor
      ? { onFocus: () => warmTextEditor() }
      : {};
  const linkClass = tone.link;
  const buttonClass = tone.button;
  const plainClass = tone.plain;
  const pressable = rowOpens || filePicksInRow;

  let name;
  if (filePicksInRow) {
    name = (
      <button
        type="button"
        draggable={false}
        ref={nameRef}
        className={buttonClass}
        onClick={(event) => {
          event.stopPropagation();
          api.select(ctx);
        }}
      >
        {label}
      </button>
    );
  } else if (rowOpens) {
    if (linkNavigation && (isDir || fileOpensViewer)) {
      const opensLightbox = !isDir && isLightboxMedia(displayName);
      name = (
        <Link
          to={isDir ? folderHref(driveId, fullPath) : fileHref(driveId, fullPath)}
          // Non-media file links replace like the hook so one Back leaves the
          // folder. Image and video links push a lightbox entry so Back closes
          // the photo viewer and lands back in this same folder.
          replace={!isDir && !opensLightbox}
          state={opensLightbox ? { lunaFileLightbox: true } : undefined}
          draggable={false}
          ref={nameRef}
          className={linkClass}
          onClick={isDir ? undefined : (event) => {
            if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
            haptic("medium");
          }}
          {...namePrefetchProps}
        >
          {label}
        </Link>
      );
    } else {
      name = (
        <button
          type="button"
          draggable={false}
          ref={nameRef}
          className={buttonClass}
          onClick={() => api.openEntry(ctx)}
          {...namePrefetchProps}
        >
          {label}
        </button>
      );
    }
  } else {
    name = (
      <div className={plainClass} draggable={false}>
        {label}
      </div>
    );
  }

  return (
    <li
      ref={measureRef}
      data-index={dataIndex}
      aria-setsize={setSize}
      aria-posinset={setSize != null && dataIndex != null ? dataIndex + 1 : undefined}
      data-file-path={fullPath}
      data-selected={isSelected ? "true" : undefined}
      className={rowClassName(surface, dense, striped, isSelected, isDrop, isLast, pressable, canDragRow)}
      {...(pressable ? pressSurfaceProps : {})}
      draggable={canDragRow}
      onClick={rowOpens ? handleRowClick : filePicksInRow ? () => api.select(ctx) : undefined}
      onDragStart={(e) => api.dragStart(ctx, e)}
      {...rowPrefetchProps}
      {...dropProps}
    >
      {!isPicker && multiSelect ? (
        <div
          data-no-row-drag
          draggable={false}
          onMouseDown={(e) => e.stopPropagation()}
          className="shrink-0"
        >
          <AnimatedCheckbox
            checked={isSelected}
            onChange={(next, e) => {
              const shift = Boolean(
                /** @type {MouseEvent|undefined} */ (e?.nativeEvent)?.shiftKey,
              );
              api.checkboxChange(fullPath, next, shift);
            }}
            aria-label={`Select ${displayName}`}
            surface={surface}
          />
        </div>
      ) : null}

      <div className={`${pressable ? "group/open " : ""}flex items-center gap-2 flex-1 min-w-0`}>
        {backup ? (
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {name}
              <Pill variant={backupHealth.variant}>{backupHealth.label}</Pill>
              {backupHealth.hint ? (
                <InfoHint content={backupHealth.hint} label="Why this backup is paused" />
              ) : null}
            </div>
            {waiting && <p className="text-sm break-words">{waiting}</p>}
            <BackupNotes notes={backup.notes} />
          </div>
        ) : name}
        {entry.private || entry.in_private ? (
          <PrivateBadge
            className={fg}
            label={entry.private ? "Private folder" : "In a private folder"}
          />
        ) : null}
        {entry.saving ? (
          <span className="text-xs shrink-0" aria-live="polite">
            Saving…
          </span>
        ) : entry.save_failed ? (
          <Pill variant="custom" className="bg-error/20 border-error/30 text-primary shrink-0">
            Didn&apos;t save
          </Pill>
        ) : null}
        {showFormBadge ? <FormResponseBadge driveId={driveId} formPath={fullPath} /> : null}
      </div>

      <div
        data-no-row-drag
        className="shrink-0 max-w-[40%] sm:max-w-none flex flex-wrap items-center justify-end gap-0.5"
        draggable={false}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {renderActions()}
      </div>
    </li>
  );
}

export default memo(FileRow);
