import { memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, HardDrive, RefreshCw } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";
import Page from "@libreloom/ui/components/ui/Page.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { dashboard as greetingMessages } from "../lib/greetings.jsx";
import SystemHealthPill from "../components/common/SystemHealthPill.jsx";
import SoftwareUpdatePill from "../components/common/SoftwareUpdatePill.jsx";
import SoftwareUpdateCard from "../components/dashboard/SoftwareUpdateCard.jsx";
import TipPill from "../components/common/TipPill.jsx";
import { KIND_ALBUM } from "../lib/access.js";
import { memberAccessRoots } from "../lib/shareTree.js";
import { PHRASE_CHECKED_TOAST, PHRASE_QUERY_KEY } from "../lib/cloudPhraseStatus.js";
import { readRecentItems } from "../lib/recentItems.js";
import { perfAppReady } from "../lib/perf.js";
import { myAccessQuery, recentsQuery } from "../lib/dashboardData.js";
import { dismissNotice, noticesQuery } from "../lib/notices.js";
import lazyWithPreload from "../lib/lazyWithPreload.js";
import usePageTitle from "../hooks/usePageTitle.js";
import useNeedsYou from "../hooks/useNeedsYou.js";
import useRevealWhenSettled from "../hooks/useRevealWhenSettled.js";
import { useConnectStatus } from "../hooks/useConnectActive.js";
import { useSoftwareUpdates } from "../hooks/useSoftwareUpdates.jsx";
import { pillChecks } from "../lib/needsYouChecks.js";
import NeedsYou from "../components/dashboard/NeedsYou.jsx";
import NoticesCard from "../components/dashboard/NoticesCard.jsx";
import RecentsCard from "../components/dashboard/RecentsCard.jsx";
import DriveHomeCard from "../components/dashboard/DriveHomeCard.jsx";
import DevicesCard from "../components/dashboard/DevicesCard.jsx";
import NewDriveCard from "../components/dashboard/NewDriveCard.jsx";
import SharedAlbumsCard from "../components/dashboard/SharedAlbumsCard.jsx";
import BackupsLine from "../components/dashboard/BackupsLine.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const ProtectSheet = lazyWithPreload(() => import("../components/files/ProtectSheet.jsx"));
const RecoveryPhraseCheck = lazyWithPreload(() => import("../components/cloud/RecoveryPhraseCheck.jsx"));
const NeedsYouCard = memo(NeedsYou);
const DashboardNotices = memo(NoticesCard);
const DashboardBackups = memo(BackupsLine);
const DashboardRecents = memo(RecentsCard);
const DashboardNewDrives = memo(NewDriveCard);

function getGreeting() {
  const today = new Date();
  const month = today.getMonth();
  const date = today.getDate();

  if (month === 0 && date === 1) return "Happy New Year, ";
  if (month === 2 && date === 8) return "Happy International Women's Day, ";
  if (month === 2 && date === 21) return "Happy Nowruz, ";
  if (month === 3 && date === 22) return "Happy Earth Day, ";
  if (month === 4 && date === 1) return "Happy Labour Day, ";
  if (month === 5 && date === 19) return "Happy Juneteenth, ";
  if (month === 9 && date === 31) return "Happy Halloween, ";
  if (month === 10 && date === 1) return "Happy Diwali, ";
  if (month === 11 && date === 25) return "Merry Christmas, ";
  if (month === 11 && date === 26) return "Happy Kwanzaa, ";
  if (month === 6 && date === 4) return "Happy Independence Day, ";

  const hoursSinceEpoch = Math.floor(today.getTime() / 43200000);
  return greetingMessages[hoursSinceEpoch % greetingMessages.length];
}

const NO_GRANTS = [];

export default function DashboardPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { addToast } = useToast();
  const greeting = useMemo(() => getGreeting(), []);
  usePageTitle("Dashboard");
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";

  const connect = useConnectStatus();
  // A Luna that Connect managed, that still holds its device token, and that Connect no longer
  // links: cloud backups are paused. Wait for the answer, so a slow or failed read never claims
  // it. A pairing window and a healthy link have their own state.
  const connectLink = useMemo(
    () =>
      connect.isLoading || connect.isError
        ? null
        : {
            managed: connect.connectManaged,
            device_token_set: connect.deviceTokenSet,
            connect_active: connect.connectActive,
            state: connect.connectState,
          },
    [
      connect.isLoading,
      connect.isError,
      connect.connectManaged,
      connect.deviceTokenSet,
      connect.connectActive,
      connect.connectState,
    ],
  );
  const { items, drives, initialLoading, driveList: adopted, pluggedIn, systemChecks: systemHealth, rows, phrase } = useNeedsYou(connectLink);
  // The same queries the two header pills read, so nothing is fetched twice. Both stay off for
  // Members. The page reads them to know whether any pill will draw: the header turns an empty
  // right-hand slot into a blank card when it splits on a phone.
  const updates = useSoftwareUpdates();
  const access = useQuery(myAccessQuery(!isAdmin));
  const notices = useQuery(noticesQuery);

  // A failed system update is something an Admin can act on, so it joins
  // "Needs you" rather than waiting to be found in Settings.
  const updateFailure = useMemo(() => {
    const data = updates.data;
    if (!isAdmin || !data) return null;
    const rolledBack = data.os_update_failed;
    const autoFailed = data.schedule?.status === "failed";
    if (!rolledBack && !autoFailed) return null;
    const version = rolledBack ? rolledBack.version : data.latest_version || "";
    const reason = !rolledBack && data.schedule?.error ? `${data.schedule.error} ` : "";
    return /** @type {import("../lib/needsYou.js").NeedsYouItem} */ ({
      id: "update:failed",
      rank: 15,
      tone: "problem",
      title: [rolledBack ? "The last update didn't start" : "Luna couldn't install the update"],
      detail: version
        ? [reason, "Version ", { name: version }, " wasn't installed. Open System updates to try again."]
        : `${reason}Open System updates to try again.`,
      action: { label: "Open system updates", href: "/settings#about" },
    });
  }, [isAdmin, updates.data]);
  const needsItems = useMemo(
    () => (updateFailure ? [...items, updateFailure].sort((a, b) => a.rank - b.rank) : items),
    [items, updateFailure],
  );
  const showUpdateCard = Boolean(
    isAdmin
    && updates.data?.update_available
    && updates.data?.automatic !== false
    && updates.data?.schedule
    && !["failed", "skipped"].includes(updates.data.schedule.status),
  );

  // Backup row that opened its protect sheet, and whether the recovery phrase check is open.
  // Both sheets stay mounted after their first open so their close animations play.
  const [sheet, setSheet] = useState(null);
  const [sheetMounted, setSheetMounted] = useState(false);
  const [checkingPhrase, setCheckingPhrase] = useState(false);
  const [phraseCheckMounted, setPhraseCheckMounted] = useState(false);

  /**
   * Runs the button on a Needs you row that the page (not a link) handles.
   * @param {import("../components/dashboard/NeedsYou.jsx").NeedsYouItem} item
   */
  const handleAction = useCallback((item) => {
    switch (item.action?.intent) {
      case "open-backup":
        setSheetMounted(true);
        setSheet(item.action.payload);
        ProtectSheet.preload().catch(() => {});
        break;
      case "check-phrase":
        setPhraseCheckMounted(true);
        setCheckingPhrase(true);
        // The wordlist and crypto live in their own chunk; fetch them while the dialog opens.
        import("../lib/cloudPhrase.js").catch(() => {});
        break;
      default:
        break;
    }
  }, []);

  /**
   * Dismiss one notice for this person. The row disappearing is the feedback;
   * only a failure needs a toast.
   * @param {{ id: string }} notice
   */
  const handleDismissNotice = useCallback((notice) => {
    dismissNotice(notice.id)
      .then(() => queryClient.invalidateQueries({ queryKey: noticesQuery.queryKey }))
      .catch(() => addToast({
        type: "error",
        message: "Luna couldn't dismiss this notice.",
        description: "Try again.",
      }));
  }, [queryClient, addToast]);

  function closeCheck() {
    setCheckingPhrase(false);
    queryClient.invalidateQueries({ queryKey: PHRASE_QUERY_KEY });
  }

  const greetingBase = greeting.endsWith(", ") ? greeting.slice(0, -2) : greeting;
  const showName = user?.display_name || user?.username;
  const greetingTitle = (
    <span className="inline-flex flex-wrap items-center justify-center gap-2">
      <span>{showName ? `${greetingBase},` : greetingBase}</span>
      <span
        className={cn(
          "m-rise",
          showName ? "opacity-100 translate-y-0" : "opacity-0 translate-y-1",
        )}
        aria-hidden={!showName}
      >
        {showName || ""}
      </span>
    </span>
  );

  // Server-backed recents list: validates existence, follows renames, and omits dead links.
  const recents = useQuery(recentsQuery(user?.username));
  const recentItems = useMemo(
    () => recents.data ?? (recents.isError ? readRecentItems(user?.username) : []),
    [recents.data, recents.isError, user?.username],
  );
  const myShares = useMemo(
    () => memberAccessRoots(Array.isArray(access.data) ? access.data : []),
    [access.data],
  );
  const grants = useMemo(() => myShares.filter((row) => row.kind !== KIND_ALBUM), [myShares]);
  const albumsShared = useMemo(() => myShares.filter((row) => row.kind === KIND_ALBUM), [myShares]);
  // Grouped once, so a drive's card gets the same array until its grants change
  // and stays memoized instead of re-rendering with every poll on the page.
  const grantsByDrive = useMemo(() => {
    const byDrive = new Map();
    for (const grant of grants) {
      const rows = byDrive.get(grant.drive_id);
      if (rows) rows.push(grant);
      else byDrive.set(grant.drive_id, [grant]);
    }
    return byDrive;
  }, [grants]);
  const memberSharesLoading = !isAdmin && access.isLoading;
  // W1/W2/W3 (luna/perf): the Dashboard is usable once its drives, files and
  // recents have answered (or failed).
  const dashboardSettled = !drives.isLoading && !recents.isLoading && !memberSharesLoading;
  useEffect(() => {
    if (dashboardSettled) perfAppReady();
  }, [dashboardSettled]);
  // The sections wait for their first reads and arrive together, instead of pushing each other
  // down one by one. A slow read cannot hold the page back for long: per-drive detail reads are
  // left to the cards' own loading states, and a stubborn read caps the wait.
  const { ready, waited } = useRevealWhenSettled(!initialLoading && dashboardSettled, 800);
  const memberHasNothingShared =
    !isAdmin &&
    !drives.isLoading &&
    !drives.isError &&
    !memberSharesLoading &&
    grants.length === 0 &&
    albumsShared.length === 0;

  // What the right-hand column holds. Its heading is always there when the column is: an Admin
  // with no drives and nothing new plugged in gets no column at all (the Needs you "No drives yet" row covers it).
  const hasRecents = recentItems.length > 0;
  const showAlbums = !isAdmin && !memberSharesLoading && albumsShared.length > 0;
  const showNothingShared = !drives.isLoading && !drives.isError && memberHasNothingShared;
  // A failed drive list is not an empty one: say so and offer a retry.
  const drivesFailed = drives.isError && adopted.length === 0;
  const showDrivesColumn =
    drivesFailed ||
    adopted.length > 0 ||
    (isAdmin && pluggedIn.length > 0) ||
    (!isAdmin && grants.length > 0) ||
    showAlbums ||
    showNothingShared;
  // "See all shared items" lives on the first drive card that is ready (the only cards that show
  // it). An unplugged, ejected or failed first drive must not take the link with it; with no
  // ready card at all, the fallback Card below carries the link instead.
  const firstReadyIndex = adopted.findIndex(
    (drive) => drive.state === "as_is" || drive.state === "readonly",
  );
  const memberHasGrants = !isAdmin && grants.length > 0;

  // Mirrors when SoftwareUpdatePill and SystemHealthPill render something. Only a slot that holds a
  // pill is passed to the header; otherwise it gets none.
  const updateReady =
    isAdmin && !updates.isLoading && !updates.error && Boolean(updates.data?.update_available);
  const pillShown = useMemo(
    () =>
      isAdmin &&
      !systemHealth.isLoading &&
      !systemHealth.error &&
      pillChecks(systemHealth.data).length > 0,
    [isAdmin, systemHealth.isLoading, systemHealth.error, systemHealth.data],
  );
  const lateClass = waited ? "m-late" : "";
  const headerPills =
    ready && (updateReady || pillShown) ? (
      <div
        data-slot="header-pills"
        className={cn("flex items-center gap-2 flex-wrap justify-end", waited && "m-late")}
      >
        <SoftwareUpdatePill />
        <SystemHealthPill />
      </div>
    ) : undefined;

  return (
    <Page
      data-slot="dashboard-page"
      title={greetingTitle}
      titleId="dashboard-title"
      padded={false}
      headerClassName="px-8 mb-8"
      headerCardClassName="group"
      leftContent={<TipPill />}
      rightContent={headerPills}
    >
      {ready && (
      <div className={cn("flex flex-col gap-8", lateClass)}>
        {needsItems.length > 0 && (
          <div className={cn("px-8", lateClass)}>
            <NeedsYouCard items={needsItems} onAction={handleAction} />
          </div>
        )}

        {showUpdateCard && (
          <div className={cn("px-8", lateClass)}>
            <SoftwareUpdateCard />
          </div>
        )}

        {notices.data?.length > 0 && (
          <div className={cn("px-8", lateClass)}>
            <DashboardNotices notices={notices.data} onDismiss={handleDismissNotice} />
          </div>
        )}

        <DevicesCard />

        {rows.length > 0 && (
          <div className={cn("px-8", lateClass)}>
            <DashboardBackups rows={rows} />
          </div>
        )}

        {(hasRecents || showDrivesColumn) && (
          <div
            className={cn(
              "grid grid-cols-1 gap-8 px-8 items-start",
              hasRecents && showDrivesColumn && "md:grid-cols-2",
            )}
          >
            {hasRecents && (
              <div className="min-w-0">
                <DashboardRecents items={recentItems} drives={adopted} />
              </div>
            )}

            {showDrivesColumn && (
              <div className="min-w-0 space-y-4">
                <h2 className="font-mono font-normal text-lg">{isAdmin ? "Drives" : "Your files"}</h2>

                {drivesFailed && (
                  <PageNotice variant="error">
                    <div className="space-y-3" role="alert">
                      <p>
                        {isAdmin ? "Luna couldn't load your drives." : "Luna couldn't load your files."}
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        surface="primary"
                        loading={drives.isFetching}
                        onClick={() => drives.refetch()}
                      >
                        <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                        Try again
                      </Button>
                    </div>
                  </PageNotice>
                )}

                {adopted.length > 0 && (
                  <div className={cn("grid grid-cols-1 gap-6", lateClass)}>
                    {adopted.map((drive, index) => (
                      <div key={drive.id}>
                        <DriveHomeCard
                          drive={drive}
                          isAdmin={isAdmin}
                          grants={grantsByDrive.get(drive.id) ?? NO_GRANTS}
                          showSeeAllShared={memberHasGrants && index === firstReadyIndex}
                        />
                      </div>
                    ))}
                  </div>
                )}

                {isAdmin && <div className={lateClass}><DashboardNewDrives drives={pluggedIn} /></div>}

                {/* Shared folders with no ready drive card to hang the link on: never a dead end. */}
                {memberHasGrants && firstReadyIndex === -1 && (
                  <Card className={lateClass}>
                    <Button size="sm" variant="outline" asChild>
                      <Link to="/shared">See all shared items <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" /></Link>
                    </Button>
                  </Card>
                )}

                {showNothingShared && (
                  <EmptyState
                    icon={HardDrive}
                    title="Nothing shared with you yet"
                    description="Ask an Admin to share a folder, drive, or album with you."
                  />
                )}

                {showAlbums && <div className={lateClass}><SharedAlbumsCard albums={albumsShared} /></div>}
              </div>
            )}
          </div>
        )}
      </div>
      )}

      <Suspense fallback={<div className="pointer-events-none fixed inset-0 z-50 grid place-items-center"><Spinner /></div>}>
        {sheetMounted && (
          <ProtectSheet
            open={sheet != null}
            driveId={sheet?.source_drive || ""}
            path={sheet?.source_path || ""}
            onClose={() => setSheet(null)}
          />
        )}
        {phraseCheckMounted && phrase?.luna_id && (
          <RecoveryPhraseCheck
            open={checkingPhrase}
            verify={(words) =>
              import("../lib/cloudPhrase.js")
                .then(({ checkPhraseWords }) => checkPhraseWords(words, phrase.luna_id))
                .then(Boolean)
            }
            onPhraseComplete={(words) =>
              import("../lib/cloudPhrase.js").then(({ prewarmPhraseKeys }) =>
                prewarmPhraseKeys(words, phrase.luna_id))
            }
            words={phrase.phrase_words}
            onVerified={() => {
              addToast(PHRASE_CHECKED_TOAST);
              closeCheck();
            }}
            onLost={() => navigate("/settings#luna_connect")}
            onClose={closeCheck}
          />
        )}
      </Suspense>
    </Page>
  );
}
