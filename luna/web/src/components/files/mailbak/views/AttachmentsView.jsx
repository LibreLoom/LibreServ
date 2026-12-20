// Attachments view: every file attached to the backed-up mail, as one grid
// with type, sender, year and order filters. A tile toggles selection; a
// single selected file can be downloaded, and a selected set can be saved to
// Files or opened at its message in Mail.
import { useMemo, useState } from "react";
import PropTypes from "prop-types";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Download, Mail, Paperclip, RefreshCw } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage, getDrives } from "../../../../lib/api.js";
import { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import SlidePages from "../../../common/SlidePages.jsx";
import FolderPickerModal from "../../FolderPickerModal.jsx";
import { attachmentUrl, saveAttachment, thumbUrl } from "../api.js";
import FilterChips from "../FilterChips.jsx";
import { formatBytes, formatWhen } from "../format.js";
import { useAttachments, usePeople } from "../queries.js";
import { useIsMdUp } from "../useIsMdUp.js";

// The selected fill from FileRow.jsx: a little of the tile's own text colour
// mixed into the card colour. Only theme CSS vars are mixed here.
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const SELECTED_BG = "bg-[color-mix(in_oklab,currentColor_14%,var(--secondary))]";

const KIND_OPTIONS = [
  { value: "all", label: "All types" },
  { value: "pdf", label: "PDFs" },
  { value: "image", label: "Images" },
  { value: "document", label: "Documents" },
  { value: "other", label: "Other" },
];

const SORT_OPTIONS = [
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "size", label: "Largest" },
];

// The years a backup can hold in its attachment filter. Newer first, the way
// the dates read in the grid. A mailbox older than ten years still lists
// everything under "any".
const THIS_YEAR = new Date().getFullYear();
const YEAR_OPTIONS = [
  { value: "", label: "any" },
  ...Array.from({ length: 10 }, (_, index) => {
    const year = THIS_YEAR - index;
    return { value: String(year), label: String(year) };
  }),
];

/**
 * The short type mark for a tile that has no thumbnail: IMG for an image,
 * otherwise the name's extension.
 * @param {{ mime?: string, name?: string }} attachment
 * @returns {string}
 */
function typeLabel(attachment) {
  if (String(attachment.mime || "").startsWith("image/")) {
    const name = String(attachment.name || "");
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1
      ? name.slice(dot + 1).toUpperCase()
      : "IMG";
  }
  const name = String(attachment.name || "");
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  return name.slice(dot + 1).toUpperCase();
}

/** A thumbnail that falls back to the type mark if the image cannot decode. */
function AttachmentThumb({ attachment, file }) {
  const [failed, setFailed] = useState(false);
  if (attachment.has_thumb && !failed) {
    return (
      <img
        src={thumbUrl(file, attachment.id)}
        alt=""
        loading="lazy"
        className="h-full w-full object-cover"
        onError={() => setFailed(true)}
      />
    );
  }
  return <span className="font-mono text-sm">{typeLabel(attachment)}</span>;
}

AttachmentThumb.propTypes = {
  attachment: PropTypes.object.isRequired,
  file: PropTypes.object.isRequired,
};

/**
 * @typedef {{
 *   id: number,
 *   name: string,
 *   mime: string,
 *   size: number,
 *   message_id: number,
 *   from_name: string,
 *   date: number,
 *   has_thumb: boolean,
 * }} AttachmentRow
 */

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   initialFrom?: string,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 * }} props
 */
export default function AttachmentsView({ file, canWrite: _canWrite, initialFrom = "", goTo }) {
  const { addToast } = useToast();
  const isMdUp = useIsMdUp();
  const [kind, setKind] = useState("all");
  const [year, setYear] = useState("");
  const [sort, setSort] = useState("newest");
  // Null until the person picks a sender here, so a jump from People can still
  // set this view's filter without an effect copying prop into state.
  const [fromPicked, setFromPicked] = useState(/** @type {string|null} */ (null));
  const from = fromPicked ?? initialFrom ?? "";
  const [selected, setSelected] = useState(/** @type {Set<number>} */ (new Set()));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(/** @type {string|null} */ (null));

  const query = useAttachments(file, { kind, from, year, sort });
  const filtered = kind !== "all" || Boolean(from || year);
  const peopleQuery = usePeople(file);
  const drivesQuery = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    enabled: pickerOpen,
  });

  const items = useMemo(
    () => (query.data?.pages || []).flatMap((page) => page?.items || []),
    [query.data],
  );
  const chosen = useMemo(
    () => /** @type {AttachmentRow[]} */ (items).filter((item) => selected.has(item.id)),
    [items, selected],
  );
  const fromOptions = useMemo(() => {
    const people = Array.isArray(peopleQuery.data) ? peopleQuery.data : [];
    return [
      { value: "", label: "any" },
      ...people.map((person) => ({ value: person.key, label: person.name || person.key })),
    ];
  }, [peopleQuery.data]);

  // The type chips are a multiselector, so each type is a page: changing it
  // slides the old grid out and the new one in, the way the view tabs do.
  // Sender, year and order filter inside the current page.
  const kindPosition = Math.max(
    0,
    KIND_OPTIONS.findIndex((option) => option.value === kind),
  );

  /** Every filter change starts a new set of results, so an old selection goes. */
  function changeFilter(setValue, value) {
    setValue(value);
    setSelected(new Set());
  }

  function toggle(attachment) {
    haptic("selection");
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(attachment.id)) next.delete(attachment.id);
      else next.add(attachment.id);
      return next;
    });
  }

  // The server sends attachment bytes as a download, so there is no preview
  // to open. Double-clicking a tile (or pressing Enter on it) downloads it,
  // and the selection bar names that action Download.
  function downloadAttachment(attachment) {
    const link = document.createElement("a");
    link.href = attachmentUrl(file, attachment.id);
    link.download = attachment.name || "attachment";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function saveToFiles(dest) {
    const ids = chosen.map((attachment) => attachment.id);
    setSaving(true);
    setSaveError(null);
    try {
      for (const id of ids) {
        await saveAttachment(file, {
          id,
          dest_drive_id: dest.driveId,
          dest_dir: dest.path,
        });
      }
      addToast({ type: "success", message: "Saved to Files." });
      setSelected(new Set());
      setPickerOpen(false);
    } catch (err) {
      setSaveError(apiErrorMessage(
        err,
        ids.length === 1 ? "Couldn't save the attachment." : "Couldn't save the attachments.",
      ));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="-mx-3 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto surface-primary px-3">
      <div className={cn(isMdUp ? "" : "overflow-x-auto")}>
        <FilterChips
          className={cn(isMdUp ? "" : "w-max flex-nowrap")}
          trailing={
            <>
              <Dropdown
                label="From:"
                aria-label="From"
                options={fromOptions}
                value={from}
                onChange={(value) => changeFilter(setFromPicked, value)}
              />
              <Dropdown
                label="Year:"
                aria-label="Year"
                options={YEAR_OPTIONS}
                value={year}
                onChange={(value) => changeFilter(setYear, value)}
              />
              <Dropdown
                label="Sort:"
                aria-label="Sort"
                options={SORT_OPTIONS}
                value={sort}
                onChange={(value) => changeFilter(setSort, value)}
              />
            </>
          }
        >
          <SegmentedControl
            aria-label="Attachment type"
            options={KIND_OPTIONS}
            value={kind}
            onChange={(value) => changeFilter(setKind, value)}
            surface="primary"
          />
        </FilterChips>
      </div>

      <SlidePages
        pageKey={kind}
        position={kindPosition}
        bleed="calc(var(--spacing) * 3)"
        className="min-h-0"
        innerClassName="flex flex-col gap-3"
      >
        {query.isPending ? (
          <div className="flex min-h-[30vh] items-center justify-center">
            <Spinner size="md" decorative />
          </div>
        ) : query.isError ? (
          <PageNotice variant="error" surface="primary">
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1">
                {apiErrorMessage(query.error, "Couldn't load the attachments.")}
              </p>
              <Button variant="outline" size="sm" surface="primary" onClick={() => query.refetch()}>
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Retry
              </Button>
            </div>
          </PageNotice>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Paperclip}
            title={filtered ? "No attachments match" : "No attachments"}
            description={
              filtered
                ? "Try a different type, sender, or year."
                : "Files attached to your mail show up here."
            }
          />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
              {items.map((attachment) => {
                const isSelected = selected.has(attachment.id);
                return (
                  <button
                    key={attachment.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggle(attachment)}
                    onDoubleClick={() => downloadAttachment(attachment)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        downloadAttachment(attachment);
                      }
                    }}
                    className={cn(
                      "flex w-full cursor-pointer flex-col overflow-hidden rounded-large-element border-2 border-transparent text-left m-state m-press-row",
                      isSelected
                        ? cn(SELECTED_BG, "border-secondary text-primary")
                        : "surface-secondary",
                    )}
                  >
                    <div className="flex aspect-[4/3] items-center justify-center surface-primary">
                      <AttachmentThumb attachment={attachment} file={file} />
                    </div>
                    <div className="min-w-0 p-2">
                      <div className="truncate">{attachment.name}</div>
                      <div className="truncate text-sm">
                        {[attachment.from_name, formatBytes(attachment.size)].filter(Boolean).join(", ")}
                      </div>
                      <div className="text-sm">{formatWhen(attachment.date)}</div>
                    </div>
                  </button>
                );
              })}
            </div>
            {query.hasNextPage ? (
              <div className="flex justify-center">
                <Button
                  variant="outline"
                  surface="primary"
                  loading={query.isFetchingNextPage}
                  onClick={() => query.fetchNextPage()}
                >
                  <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
                  Load more
                </Button>
              </div>
            ) : null}
          </>
        )}
      </SlidePages>

      {chosen.length > 0 ? (
        <div className="sticky bottom-0 z-10 mt-auto">
          <Card noHeightAnim padding={false} className="flex flex-wrap items-center gap-3 px-4 py-2">
            <span className="min-w-0 flex-1">{chosen.length} selected</span>
            {chosen.length === 1 ? (
              <Button asChild variant="outline" size="sm">
                <a
                  href={attachmentUrl(file, chosen[0].id)}
                  download={chosen[0].name || "attachment"}
                >
                  <Download size={ICON_SIZE.sm} aria-hidden="true" />
                  Download
                </a>
              </Button>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setSaveError(null);
                setPickerOpen(true);
              }}
            >
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Save to Files
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!goTo}
              onClick={() => goTo?.("mail", { messageId: chosen[0].message_id })}
            >
              <Mail size={ICON_SIZE.sm} aria-hidden="true" />
              Show messages
            </Button>
          </Card>
        </div>
      ) : null}

      {pickerOpen ? (
        <FolderPickerModal
          open
          title="Save to Files"
          drives={drivesQuery.data || []}
          initialDriveId={file.driveId}
          initialPath=""
          busy={saving}
          error={saveError}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onConfirm={saveToFiles}
          onClose={() => {
            setPickerOpen(false);
            setSaveError(null);
          }}
        />
      ) : null}
    </div>
  );
}

AttachmentsView.propTypes = {
  file: PropTypes.shape({
    driveId: PropTypes.string.isRequired,
    path: PropTypes.string.isRequired,
  }).isRequired,
  canWrite: PropTypes.bool,
  initialFrom: PropTypes.string,
  goTo: PropTypes.func,
};
