import { memo, Suspense, useCallback, useDeferredValue, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowRight, File as FileIcon, Folder, Image as ImageIcon, LogOut, RefreshCw, Search, Settings2 } from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import Table from "@libreloom/ui/components/common/Table.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import LinearProgress from "@libreloom/ui/components/common/LinearProgress.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import SlidePages from "../components/common/SlidePages.jsx";
import lazyWithPreload from "../lib/lazyWithPreload.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { apiErrorMessage, deleteJson, getJson } from "../lib/api";
import {
  CAP,
  KIND_ALBUM,
  canSeeLinks,
  hasCap,
  capsLabel,
  shareSubjectFromRow,
  sharedItemAction,
  sharedItemHref,
} from "../lib/access.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import usePageTitle from "../hooks/usePageTitle.js";
import useFileSearch from "../hooks/useFileSearch.js";
import FileSearchStatus from "../components/files/FileSearchStatus.jsx";
import { MIN_SEARCH_LENGTH, sharedSubjectKey } from "../lib/fileSearch.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

// The share sheet (and the person/link dialogs it owns) only matter after
// someone presses Manage or Share, so keep its code out of the page's first
// route change.
const ShareSheet = lazyWithPreload(() => import("../components/share/ShareSheet.jsx"));


function SubjectIcon({ kind, isFile }) {
  const Icon = kind === KIND_ALBUM ? ImageIcon : isFile ? FileIcon : Folder;
  return <Icon size={18} className="shrink-0" aria-hidden="true" />;
}

function opensAlbumSharing(row) {
  return row.kind === KIND_ALBUM && !hasCap(row.caps, CAP.VIEW) && canSeeLinks(row.caps);
}

function subjectSubtitle(row) {
  if (row.kind === KIND_ALBUM) return `Album · ${row.drive_label}`;
  if (row.path) return `${row.drive_label} · ${row.path}`;
  // Whole-drive grants name the drive in the header — don't repeat it.
  return "Whole drive";
}

function CapsPill({ caps, album, file }) {
  const variant = caps === "full" ? "success" : caps === "upload" ? "warning" : "info";
  return <Pill variant={variant}>{capsLabel(caps, { album, file })}</Pill>;
}

const NO_ITEMS = [];

// Cell contents are separate memo components on purpose. Typing in the filter
// rebuilds the table; without this every remaining row rebuilt its icon,
// access pill and action buttons, and that re-render (not the row FLIP) is what
// dropped frames around the search box (group 02 measured 364-553ms of script
// in the window). The row objects keep their identity across a filter change,
// so a row that stays put bails out here and only the wrapper cells are rebuilt.
/** @type {import("react").NamedExoticComponent<{ row: any }>} */
const WithMeItem = memo(function WithMeItem({ row }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <SubjectIcon kind={row.kind} isFile={row.is_file} />
      <span className="min-w-0 text-sm truncate">{row.name}</span>
    </span>
  );
});

/** @type {import("react").NamedExoticComponent<{ row: any }>} */
const AccessCell = memo(function AccessCell({ row }) {
  return <CapsPill caps={row.caps} album={row.kind === KIND_ALBUM} file={row.is_file} />;
});

/** @type {import("react").NamedExoticComponent<{ row: any, onManage: any, onLeave: any }>} */
const WithMeActions = memo(function WithMeActions({ row, onManage, onLeave }) {
  return (
    <span className="flex items-center justify-end gap-2">
      {row.exists !== false && opensAlbumSharing(row) ? (
        <Button size="sm" variant="primary" onClick={() => onManage(shareSubjectFromRow(row))}>
          <Share size={ICON_SIZE.sm} aria-hidden="true" />
          Share
        </Button>
      ) : row.exists !== false ? (
        <Button size="sm" variant="primary" asChild>
          <Link to={sharedItemHref(row)}>{sharedItemAction(row)} <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
        </Button>
      ) : (
        <span className="text-primary text-xs">Unavailable</span>
      )}
      <Button
        size="sm"
        variant="ghost"
        surface="secondary"
        onClick={() => onLeave(row)}
      >
        <LogOut size={ICON_SIZE.sm} aria-hidden="true" />
        Leave
      </Button>
    </span>
  );
});

/** @type {import("react").NamedExoticComponent<{ item: any }>} */
const ManageItem = memo(function ManageItem({ item }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <SubjectIcon kind={item.kind} isFile={item.is_file} />
      <span className="min-w-0">
        <span className="block font-mono text-sm truncate">
          {item.name || item.path || item.drive_label}
        </span>
        {!item.exists && (
          <span className="block text-xs">
            Unavailable
          </span>
        )}
      </span>
    </span>
  );
});

/** @type {import("react").NamedExoticComponent<{ item: any, onManage: any }>} */
const ManageShared = memo(function ManageShared({ item, onManage }) {
  return (
    // The Manage button nests at the row's right edge —
    // it's the row's own affordance, not a separate
    // trailing column.
    <span className="flex items-center justify-between gap-2">
      <span className="flex flex-wrap gap-1">
        {item.members?.length > 0 && (
          <Pill variant="info">
            {item.members.length} {item.members.length === 1 ? "person" : "people"}
          </Pill>
        )}
        {item.links?.length > 0 && (
          <Pill variant="success">
            {item.links.length} {item.links.length === 1 ? "link" : "links"}
          </Pill>
        )}
      </span>
      <Button
        size="sm"
        variant="outline"
        surface="secondary"
        onClick={() => onManage(shareSubjectFromRow(item))}
      >
        <Settings2 size={ICON_SIZE.sm} aria-hidden="true" />
        Manage
      </Button>
    </span>
  );
});

/** The Manage tab's rows carry their own key; build them once per data change
 *  so filtering does not hand the table a fresh object for every row. */
function keyedSubjects(rows) {
  return rows.map((s) => ({
    ...s,
    key: `${s.kind}:${s.drive_id}:${s.path}:${s.album_id}`,
  }));
}

const WITH_ME_COLUMNS = (onManage, onLeave) => [
  {
    key: "item",
    label: "Item",
    render: (row) => <WithMeItem row={row} />,
  },
  {
    key: "where",
    label: "Where",
    render: (row) => subjectSubtitle(row),
  },
  {
    key: "access",
    label: "Access",
    render: (row) => <AccessCell row={row} />,
  },
  {
    key: "shared_by",
    label: "Shared by",
    // Empty when the account that shared it no longer exists.
    render: (row) => row.shared_by || "Unknown",
  },
  {
    key: "actions",
    label: "Actions",
    srOnly: true,
    align: "right",
    noRowClick: true,
    render: (row) => <WithMeActions row={row} onManage={onManage} onLeave={onLeave} />,
  },
];

const MANAGE_COLUMNS = (onManage) => [
  {
    key: "item",
    label: "Item",
    render: (item) => <ManageItem item={item} />,
  },
  {
    key: "where",
    label: "Where",
    render: (item) => subjectSubtitle(item),
  },
  {
    key: "shared",
    label: "Shared with",
    render: (item) => <ManageShared item={item} onManage={onManage} />,
  },
];

const SharedItems = memo(/**
 * Only the active tab is filtered. Keep its table off the input's urgent render.
 * @param {{
 *   tab: string,
 *   rows: any[],
 *   search: string,
 *   matchedKeys: Set<string>,
 *   searching: boolean,
 *   scanning: boolean,
 *   incomplete: boolean,
 *   failed: boolean,
 *   onManage: (subject: import("../lib/access.js").ShareSubject) => void,
 *   onLeave: (row: any) => void,
 *   onOpen: (href: string) => void,
 * }} props
 */ function SharedItems({
  tab,
  rows,
  search,
  matchedKeys,
  searching,
  scanning,
  incomplete,
  failed,
  onManage,
  onLeave,
  onOpen,
}) {
  const query = search.toLowerCase();
  const keyed = useMemo(
    () => (tab === "manage" ? keyedSubjects(rows) : rows),
    [tab, rows],
  );
  const shownItems = useMemo(() => {
    if (!query) return keyed;
    return keyed.filter((row) =>
      (row.name || "").toLowerCase().includes(query)
      || (row.path || "").toLowerCase().includes(query)
      || (row.drive_label || "").toLowerCase().includes(query)
      || matchedKeys.has(sharedSubjectKey(row)),
    );
  }, [keyed, query, matchedKeys]);
  /** @param {string} idleTitle @param {string} idleText @param {string} noneText */
  const emptyFor = (idleTitle, idleText, noneText) => {
    if (searching) {
      return (
        <EmptyState
          icon={Search}
          title="Searching…"
          description="Looking for matches in the files you can open."
        />
      );
    }
    if (query && scanning) {
      return (
        <EmptyState
          icon={Search}
          title="Nothing yet"
          description="Luna is still reading your drives and files. Matches appear here as they're found."
        />
      );
    }
    if (query && incomplete) {
      return (
        <EmptyState
          icon={Search}
          title="Luna couldn't check every match"
          description="Try again, or type more words."
        />
      );
    }
    if (query && failed) {
      return (
        <EmptyState
          icon={Search}
          title="Luna couldn't search shared items"
          description="Try again in a moment."
        />
      );
    }
    return (
      <EmptyState
        icon={Share}
        title={query ? "Nothing matches" : idleTitle}
        description={query ? noneText : idleText}
      />
    );
  };
  const withMeColumns = useMemo(() => WITH_ME_COLUMNS(onManage, onLeave), [onManage, onLeave]);
  const manageColumns = useMemo(() => MANAGE_COLUMNS(onManage), [onManage]);

  return (
    <SlidePages pageKey={tab} position={tab === "manage" ? 1 : 0} bleed="calc(var(--spacing) * 8)">
      {tab === "with_me" && (
        shownItems.length === 0 ? (
          emptyFor(
            "Nothing shared with you yet",
            "When someone shares a file, folder, drive, or album with you, it shows here.",
            `Nothing shared with you matches "${search}".`,
          )
        ) : (
          <Card
            surface="primary"
            padding={false}
            noHeightAnim
            className="overflow-hidden border-0 md:border-2 bg-transparent md:bg-primary"
          >
            <div className="overflow-x-auto">
              <Table
                columns={withMeColumns}
                data={shownItems}
                rowKey="id"
                mobileCards
                striped
                onRowClick={(row) => {
                  if (row.exists === false) return;
                  if (opensAlbumSharing(row)) {
                    onManage(shareSubjectFromRow(row));
                  } else {
                    onOpen(sharedItemHref(row));
                  }
                }}
              />
            </div>
          </Card>
        )
      )}

      {tab === "manage" && (
        shownItems.length === 0 ? (
          emptyFor(
            "Nothing shared yet",
            "Use the share button on a file, folder, drive, or album. Everything you share shows here.",
            `Nothing you manage matches "${search}".`,
          )
        ) : (
          <Card
            surface="primary"
            padding={false}
            noHeightAnim
            className="overflow-hidden border-0 md:border-2 bg-transparent md:bg-primary"
          >
            <div className="overflow-x-auto">
              <Table
                columns={manageColumns}
                data={shownItems}
                rowKey="key"
                mobileCards
                striped
                onRowClick={(s) => onManage(shareSubjectFromRow(s))}
              />
            </div>
          </Card>
        )
      )}
    </SlidePages>
  );
});

export default function SharedPage() {
  usePageTitle("Shared");
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [managing, setManaging] = useState(null);
  const [shareMounted, setShareMounted] = useState(false);
  const [leaving, setLeaving] = useState(null);
  const [leaveError, setLeaveError] = useState(null);
  const [chosenTab, setChosenTab] = useState(null);
  const [search, setSearch] = useState("");
  const searchRef = useRef(/** @type {HTMLInputElement | null} */ (null));

  useShortcut("/", () => {
    const input = searchRef.current;
    if (!input) return false;
    input.focus();
    input.select();
    return true;
  }, { label: "Search shared items", group: "Search", priority: 1 });

  const mine = useQuery({
    queryKey: ["access-mine"],
    queryFn: () => getJson("/api/v1/access/mine"),
  });

  const leave = useMutation({
    mutationFn: (id) => deleteJson(`/api/v1/access/members/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "You left the share." });
      setLeaving(null);
      setLeaveError(null);
      queryClient.invalidateQueries({ queryKey: ["access-mine"] });
      queryClient.invalidateQueries({ queryKey: ["my-access"] });
      queryClient.invalidateQueries({ queryKey: ["drives"] });
      queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
      queryClient.invalidateQueries({ queryKey: ["files"] });
    },
    onError: (err) => {
      haptic("error");
      setLeaveError(apiErrorMessage(err, "Couldn't leave that share. Try again."));
    },
  });

  const sharing = mine.data?.sharing || NO_ITEMS;
  const withMe = mine.data?.with_me || NO_ITEMS;
  const tab = chosenTab ?? (isAdmin && withMe.length === 0 ? "manage" : "with_me");
  const deferredSearch = useDeferredValue(search.trim());
  const sharedSearch = useFileSearch(deferredSearch, {
    enabled: mine.isSuccess,
    scope: { kind: "shared", tab: tab === "manage" ? "manage" : "with_me" },
  });
  const matchedKeys = useMemo(
    () => new Set(sharedSearch.hits.map(sharedSubjectKey)),
    [sharedSearch.hits],
  );
  const scanning = Boolean(sharedSearch.scan?.scanning || sharedSearch.scan?.contents_reading);
  const openLeave = useCallback((row) => {
    setLeaveError(null);
    setLeaving(row);
  }, []);
  const openShare = useCallback((subject) => {
    setShareMounted(true);
    setManaging(subject);
  }, []);

  return (
    <Page title="Shared" titleId="shared-title">
      {mine.isLoading && (
        <div className="flex items-center justify-center gap-3 py-20 text-secondary" role="status">
          <p className="text-sm font-mono">Loading…</p>
          <Spinner size="lg" decorative className="text-secondary" />
        </div>
      )}
      {mine.isError && (
        <PageNotice variant="error">
          {apiErrorMessage(mine.error, "Couldn't load sharing. Refresh and try again.")}
        </PageNotice>
      )}

      {mine.isSuccess && (
        <div className="m-late">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <SegmentedControl
              surface="primary"
              value={tab}
              onChange={setChosenTab}
              aria-label="Shared items"
              options={[
                { value: "with_me", label: "Shared with you" },
                { value: "manage", label: "Manage sharing" },
              ]}
            />
            <label className="flex min-w-48 flex-1 items-center gap-2 rounded-pill border-2 border-transparent surface-secondary px-3 py-1 focus-within:border-accent m-state">
              <Search size={14} className="shrink-0" aria-hidden="true" />
              <input
                ref={searchRef}
                type="text"
                className="min-w-0 flex-1 appearance-none border-0 bg-transparent text-sm text-primary shadow-none outline-none no-focus-outline"
                placeholder="Find a shared item"
                aria-label="Find a shared item"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
              />
              {sharedSearch.active && (sharedSearch.isLoading || sharedSearch.isUpdating) ? (
                <Spinner size="sm" label="Searching shared items" />
              ) : null}
            </label>
            {deferredSearch.length >= MIN_SEARCH_LENGTH ? (
              <FileSearchStatus scan={sharedSearch.scan} surface="secondary" />
            ) : null}
          </div>

          <LinearProgress
            active={sharedSearch.isUpdating}
            delayMs={150}
            surface="primary"
            label="Updating results"
            className="mb-3"
          />
          {sharedSearch.isError && (
            <PageNotice variant="error" className="mb-4">
              <span className="flex flex-wrap items-center justify-between gap-2">
                {apiErrorMessage(sharedSearch.error, "Luna couldn't search shared items right now.")}
                <Button variant="outline" surface="primary" size="sm" onClick={() => sharedSearch.retry()}>
                  <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                  Try again
                </Button>
              </span>
            </PageNotice>
          )}

          <SharedItems
            tab={tab}
            rows={tab === "manage" ? sharing : withMe}
            search={deferredSearch}
            matchedKeys={matchedKeys}
            searching={sharedSearch.searching}
            scanning={scanning}
            incomplete={sharedSearch.incomplete}
            failed={sharedSearch.isError}
            onManage={openShare}
            onLeave={openLeave}
            onOpen={navigate}
          />
        </div>
      )}

      {shareMounted && (
        <Suspense
          fallback={managing ? (
            <div className="pointer-events-none fixed inset-0 z-50 grid place-items-center"><Spinner /></div>
          ) : null}
        >
          <ShareSheet
            open={managing != null}
            subject={managing}
            onClose={() => setManaging(null)}
          />
        </Suspense>
      )}
      <ConfirmModal
        open={leaving != null}
        title={leaving ? `Leave ${leaving.name}?` : "Leave this share?"}
        variant="danger-undoable"
        confirmLabel="Leave"
        loading={leave.isPending}
        error={leaveError}
        onClose={() => {
          setLeaving(null);
          setLeaveError(null);
        }}
        onConfirm={() => leaving && leave.mutate(leaving.id)}
      >
        <p className="text-primary text-sm">
          You lose the access this share gives you. Your access through other shared folders stays.
        </p>
      </ConfirmModal>
    </Page>
  );
}
