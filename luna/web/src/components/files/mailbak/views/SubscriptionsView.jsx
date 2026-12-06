// Subscriptions view: senders whose mail carries a list header or an
// unsubscribe link, ranked by the space they take, how many messages they sent
// or how recently they wrote. Deleting a sender here stages every message from
// that sender; the frame's Save removes them and frees the space.
import { useState } from "react";
import PropTypes from "prop-types";
import { Link as LinkIcon, Newspaper, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Table from "@libreloom/ui/components/common/Table.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import DeleteConfirm from "../DeleteConfirm.jsx";
import FilterChips from "../FilterChips.jsx";
import PendingBanner from "../PendingBanner.jsx";
import { formatBytes, formatWhen } from "../format.js";
import { useStageDeletes, useSubscriptions, useUnstageDeletes } from "../queries.js";
import { useIsMdUp } from "../useIsMdUp.js";

const SORTS = [
  { value: "space", label: "By space" },
  { value: "count", label: "By count" },
  { value: "recent", label: "By last received" },
];

const SOURCES_HINT = "Found from the List-Id and List-Unsubscribe headers in your mail.";

/**
 * @typedef {{
 *   key: string,
 *   name: string,
 *   addr: string,
 *   count: number,
 *   bytes: number,
 *   last: number,
 *   unsubscribe_url: string | null,
 *   pending_delete?: boolean,
 * }} SubscriptionRow
 */

/** `311 messages` or `1 message`, with the number the way the reader writes it. */
function messagesLabel(count) {
  const n = Number(count) || 0;
  return `${n.toLocaleString()} ${n === 1 ? "message" : "messages"}`;
}

/** `All 311 messages` for a whole sender, or `1 message` when there is one. */
function allMessages(count) {
  const n = Number(count) || 0;
  return n === 1 ? "1 message" : `All ${n.toLocaleString()} messages`;
}

/**
 * The two row actions. The unsubscribe link is only shown when the mail had an
 * `http(s)` link to offer; deleting is only for people with Write access.
 *
 * @param {{
 *   row: SubscriptionRow,
 *   canWrite: boolean,
 *   onDelete: (row: SubscriptionRow) => void,
 *   className?: string,
 * }} props
 */
function RowActions({ row, canWrite, onDelete, className = "" }) {
  return (
    <div className={cn("flex flex-wrap items-center justify-end gap-2", className)}>
      {row.unsubscribe_url ? (
        <Button asChild variant="outline" size="sm">
          <a href={row.unsubscribe_url} target="_blank" rel="noopener noreferrer">
            <LinkIcon size={ICON_SIZE.sm} aria-hidden="true" />
            Unsubscribe page
          </a>
        </Button>
      ) : null}
      {canWrite ? (
        <Button variant="outline" size="sm" onClick={() => onDelete(row)}>
          <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
          Delete from backup
        </Button>
      ) : null}
    </div>
  );
}

/**
 * One sender as a phone card: the name and address, when they last wrote, the
 * two numbers and the same actions as the table row.
 *
 * @param {{
 *   row: SubscriptionRow,
 *   canWrite: boolean,
 *   onDelete: (row: SubscriptionRow) => void,
 * }} props
 */
function MobileSubscriptionCard({ row, canWrite, onDelete }) {
  const pending = Boolean(row.pending_delete);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className={cn("truncate", pending && "line-through")}>{row.name}</div>
          <div className="truncate text-sm">
            {pending ? "Deleted from this backup when you save" : row.addr}
          </div>
        </div>
        <span className="shrink-0 text-sm">{formatWhen(row.last)}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 text-sm">
        <span>{messagesLabel(row.count)}</span>
        <span>{formatBytes(row.bytes)}</span>
      </div>
      {/* A tap on an action is not a tap on the row behind it. */}
      <div onClick={(event) => event.stopPropagation()}>
        <RowActions row={row} canWrite={canWrite} onDelete={onDelete} className="justify-start" />
      </div>
    </div>
  );
}

/**
 * The Subscriptions view. A sender row opens Mail filtered to that address;
 * deleting a sender asks once, then stages every message from them for the
 * frame's Save. Undo stays available until then.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 * }} props
 */
export default function SubscriptionsView({ file, canWrite = false, goTo }) {
  const isMdUp = useIsMdUp();
  const { addToast } = useToast();
  const [sort, setSort] = useState("space");
  const [subject, setSubject] = useState(/** @type {SubscriptionRow | null} */ (null));
  const query = useSubscriptions(file, { sort });
  const stage = useStageDeletes(file);
  const unstage = useUnstageDeletes(file);

  const rows = Array.isArray(query.data) ? query.data : [];
  const pendingRows = rows.filter((row) => row.pending_delete);
  const pendingCount = pendingRows.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
  const pendingLabel = pendingRows.length === 1
    ? (
      <>
        {allMessages(pendingCount)} from <InlinePill>{pendingRows[0].name}</InlinePill> will be
        deleted when you save
      </>
    )
    : undefined;

  /** @param {SubscriptionRow} row */
  function askDelete(row) {
    stage.reset();
    setSubject(row);
  }

  function closeConfirm() {
    stage.reset();
    setSubject(null);
  }

  function confirmDelete() {
    if (!subject) return;
    // The row's key is its List-ID when it has one, so every address on the
    // list is staged, not only the newest sender's messages.
    stage.mutate({ sender: subject.key }, {
      onSuccess: () => setSubject(null),
    });
  }

  async function undoStaged() {
    try {
      for (const row of pendingRows) {
        await unstage.mutateAsync({ sender: row.key });
      }
    } catch {
      addToast({
        type: "error",
        message: "Couldn't undo the delete.",
        description: "Try again.",
      });
    }
  }

  const columns = [
    {
      key: "name",
      label: "Sender",
      render: (/** @type {SubscriptionRow} */ row) => (
        <div className="min-w-0">
          <div className={cn("truncate", row.pending_delete && "line-through")}>{row.name}</div>
          <div className="truncate text-sm">
            {row.pending_delete ? "Deleted from this backup when you save" : row.addr}
          </div>
        </div>
      ),
    },
    {
      key: "count",
      label: "Messages",
      align: "right",
      render: (/** @type {SubscriptionRow} */ row) => Number(row.count || 0).toLocaleString(),
    },
    {
      key: "bytes",
      label: "Space",
      align: "right",
      render: (/** @type {SubscriptionRow} */ row) => formatBytes(row.bytes),
    },
    {
      key: "last",
      label: "Last",
      render: (/** @type {SubscriptionRow} */ row) => formatWhen(row.last),
    },
    {
      key: "actions",
      label: "Actions",
      srOnly: true,
      align: "right",
      noRowClick: true,
      render: (/** @type {SubscriptionRow} */ row) => (
        <RowActions row={row} canWrite={canWrite} onDelete={askDelete} />
      ),
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto surface-primary">
      <FilterChips
        trailing={isMdUp ? (
          <span className="text-sm">{SOURCES_HINT}</span>
        ) : (
          <InfoHint surface="primary" label="Where subscriptions come from" content={SOURCES_HINT} />
        )}
      >
        <SegmentedControl
          aria-label="Sort subscriptions"
          options={SORTS}
          value={sort}
          onChange={setSort}
          surface="primary"
        />
      </FilterChips>

      {query.isPending ? (
        <div className="flex min-h-[30vh] items-center justify-center">
          <Spinner size="md" decorative />
        </div>
      ) : query.isError ? (
        <PageNotice variant="error">
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1">
              {apiErrorMessage(query.error, "Couldn't load the subscriptions.")}
            </p>
            <Button variant="outline" size="sm" surface="primary" onClick={() => query.refetch()}>
              Retry
            </Button>
          </div>
        </PageNotice>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Newspaper}
          title="No subscriptions found"
          description="Senders with an unsubscribe link show up here."
        />
      ) : (
        <>
          {pendingRows.length > 0 ? (
            <PendingBanner count={pendingCount} onUndo={undoStaged} label={pendingLabel} />
          ) : null}

          <Table
            columns={columns}
            data={rows}
            rowKey="key"
            ariaLabel="Subscriptions"
            surface="primary"
            onRowClick={goTo
              ? (row) => goTo("mail", { from: row.addr, from_name: row.name })
              : undefined}
            mobileCards
            renderMobileCard={(/** @type {SubscriptionRow} */ row) => (
              <MobileSubscriptionCard row={row} canWrite={canWrite} onDelete={askDelete} />
            )}
          />

          <p className="text-sm">
            Luna can't unsubscribe for you. The link opens the sender's own page.
          </p>
        </>
      )}

      <DeleteConfirm
        open={Boolean(subject)}
        onClose={closeConfirm}
        onConfirm={confirmDelete}
        loading={stage.isPending}
        title="Delete from backup?"
      >
        {subject ? (
          <div className="space-y-3">
            <p>
              {allMessages(subject.count)} from <InlinePill>{subject.name}</InlinePill>{" "}
              ({formatBytes(subject.bytes)}) will be deleted from this backup when you save. Your
              email account is not touched.
            </p>
            {stage.isError ? (
              <InlineError>
                {apiErrorMessage(stage.error, "Couldn't delete these messages.")}
              </InlineError>
            ) : null}
          </div>
        ) : null}
      </DeleteConfirm>
    </div>
  );
}

SubscriptionsView.propTypes = {
  file: PropTypes.shape({
    driveId: PropTypes.string.isRequired,
    path: PropTypes.string.isRequired,
  }).isRequired,
  canWrite: PropTypes.bool,
  goTo: PropTypes.func,
};
