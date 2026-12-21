import { useRef } from "react";
import { ChevronDown, Circle, Mail, Paperclip, RefreshCw, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { useFlipList } from "@libreloom/ui/motion/useFlip.js";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import SlidePages from "../../../common/SlidePages.jsx";
import { formatWhen } from "../format.js";
import Avatar from "../Avatar.jsx";
import FilterChips from "../FilterChips.jsx";
import ListRow from "../ListRow.jsx";
import PendingBanner from "../PendingBanner.jsx";
import { useConversations, useDeletes, useUnstageDeletes } from "../queries.js";

/**
 * The rows of one page of the Conversations / Flat list control.
 *
 * A page owns its own FLIP group: the page that slides out is still in the
 * document, so a shared list would be measured with one page under the other,
 * and its removal would take the surviving page's ref with it. A fresh page
 * only records where its rows are, and the slide is the whole transition.
 *
 * @param {{
 *   items: any[],
 *   selectedId?: number | null,
 *   onSelect?: (id: number) => void,
 *   hasNextPage?: boolean,
 *   fetchingNextPage?: boolean,
 *   onLoadMore?: () => void,
 * }} props
 */
function ConversationRows({
  items,
  selectedId = null,
  onSelect,
  hasNextPage = false,
  fetchingNextPage = false,
  onLoadMore,
}) {
  const listRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  useFlipList(listRef, items.map((item) => `${item.folder}:${item.id}`).join("\u0000"));

  return (
    <div ref={listRef} className="m-late flex flex-col gap-2">
      {items.map((item) => {
        const person = item.people?.[0];
        const name = person?.name || person?.addr || "";
        return (
          <ListRow
            key={`${item.folder}:${item.id}`}
            flipKey={`${item.folder}:${item.id}`}
            selected={item.id === selectedId}
            onClick={() => onSelect?.(item.id)}
            struck={Boolean(item.pending_delete)}
            leading={<Avatar name={name} />}
            title={(
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 truncate">{name}</span>
                {item.unread ? (
                  <>
                    <Circle
                      size={ICON_SIZE.xs}
                      className="shrink-0 fill-current"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 text-sm">unread</span>
                  </>
                ) : null}
              </span>
            )}
            subtitle={(
              <span className="block min-w-0">
                <span className="block truncate">{item.subject}</span>
                {item.snippet ? <span className="block truncate text-sm">{item.snippet}</span> : null}
              </span>
            )}
            meta={(
              <span className="flex flex-col items-end gap-1">
                <span className="whitespace-nowrap">{formatWhen(item.date)}</span>
                <span className="flex items-center gap-1">
                  {item.has_attachments ? (
                    <>
                      <Paperclip size={ICON_SIZE.xs} aria-hidden="true" />
                      <span className="sr-only">Has attachments</span>
                    </>
                  ) : null}
                  {(item.count || 1) > 1 ? <Pill variant="muted">{item.count}</Pill> : null}
                </span>
              </span>
            )}
          />
        );
      })}
      {hasNextPage ? (
        <Button
          variant="outline"
          surface="primary"
          loading={fetchingNextPage}
          onClick={() => onLoadMore?.()}
        >
          <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
          Load more
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The conversation list: a filter row, the staged-delete banner, then one
 * row per conversation (or per message in the flat list). Dense on purpose:
 * a sender's name and the subject share the row, and the small line under
 * the subject is the message snippet.
 *
 * The two modes are the pages of one control, so changing it slides the old
 * list out and the new one in instead of swapping the rows in place.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   folder?: string,
 *   selectedId?: number | null,
 *   onSelect?: (id: number) => void,
 *   filters?: { q?: string, from?: string, from_name?: string, year?: string, flat?: boolean },
 *   onFilters?: (patch: Record<string, unknown>) => void,
 *   slideBleed?: string,
 *   className?: string,
 * }} props
 */
export default function ConversationList({
  file,
  folder = "",
  selectedId = null,
  onSelect,
  filters = {},
  onFilters,
  slideBleed = "0px",
  className = "",
}) {
  const q = useConversations(file, {
    folder: folder || undefined,
    q: filters.q || undefined,
    from: filters.from || undefined,
    year: filters.year || undefined,
    flat: filters.flat ? 1 : undefined,
  });
  const deletes = useDeletes(file);
  const unstage = useUnstageDeletes(file);
  const { addToast } = useToast();

  const items = (q.data?.pages || []).flatMap((page) => page.items || []);
  const pendingIds = deletes.data?.message_ids || [];
  const filtered = Boolean(filters.q || filters.from || filters.year || folder);
  const flat = Boolean(filters.flat);

  const undo = () => {
    if (pendingIds.length === 0) return;
    unstage.mutate(
      { message_ids: pendingIds },
      {
        onError: () => addToast({
          type: "error",
          message: "Couldn't undo the staged delete.",
          description: "Try again.",
        }),
      },
    );
  };

  return (
    <div className={cn("flex min-h-0 flex-col gap-2", className)}>
      <FilterChips>
        <SegmentedControl
          surface="primary"
          aria-label="Conversations or a flat message list"
          value={flat ? "flat" : "conversations"}
          onChange={(value) => onFilters?.({ flat: value === "flat" })}
          options={[
            { value: "conversations", label: "Conversations" },
            { value: "flat", label: "Flat list" },
          ]}
        />
        {filters.from ? (
          <Button
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => onFilters?.({ from: "", from_name: "" })}
          >
            From: {filters.from_name || filters.from}
            <X size={ICON_SIZE.xs} aria-hidden="true" />
          </Button>
        ) : null}
        {filters.year ? (
          <Button
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => onFilters?.({ year: "" })}
          >
            Year: {filters.year}
            <X size={ICON_SIZE.xs} aria-hidden="true" />
          </Button>
        ) : null}
      </FilterChips>

      <PendingBanner count={deletes.data?.count || 0} onUndo={pendingIds.length ? undo : undefined} />

      <SlidePages
        pageKey={flat ? "flat" : "conversations"}
        position={flat ? 1 : 0}
        bleed={slideBleed}
        className="min-h-0"
      >
        {q.isPending ? (
          <div className="m-late flex min-h-[30vh] items-center justify-center">
            <Spinner size="md" decorative />
          </div>
        ) : q.isError ? (
          <PageNotice variant="error">
            <div className="flex flex-wrap items-center gap-3">
              <span>{apiErrorMessage(q.error, "Couldn't load the mail list.")}</span>
              <Button size="sm" variant="outline" surface="primary" onClick={() => q.refetch()}>
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Retry
              </Button>
            </div>
          </PageNotice>
        ) : items.length === 0 ? (
          <EmptyState
            icon={Mail}
            title={filtered ? "No mail matches" : "Nothing here yet"}
            description={
              filtered
                ? "Try a different search, or clear a folder or year filter."
                : "Mail shows up after the first backup finishes."
            }
          />
        ) : (
          <ConversationRows
            items={items}
            selectedId={selectedId}
            onSelect={onSelect}
            hasNextPage={q.hasNextPage}
            fetchingNextPage={q.isFetchingNextPage}
            onLoadMore={() => q.fetchNextPage()}
          />
        )}
      </SlidePages>
    </div>
  );
}
