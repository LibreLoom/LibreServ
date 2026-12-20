// The email backup's working screen: search and status on top, the seven views
// as tabs (a bottom bar on a phone), and the active view below. Cross-view
// links carry what the next view needs (a person, a message, a sender filter)
// through goTo. Settings replaces the view area; the back arrow returns.
import { useCallback, useState } from "react";
import PropTypes from "prop-types";
import { useIsMdUp } from "./useIsMdUp.js";
import MoreSheet from "./MoreSheet.jsx";
import PhoneNav from "./PhoneNav.jsx";
import SettingsView from "./SettingsView.jsx";
import TopStrip from "./TopStrip.jsx";
import ViewTabs from "./ViewTabs.jsx";
import AttachmentsView from "./views/AttachmentsView.jsx";
import CalendarView from "./views/CalendarView.jsx";
import LeftView from "./views/LeftView.jsx";
import MailView from "./views/MailView.jsx";
import PeopleView from "./views/PeopleView.jsx";
import StorageView from "./views/StorageView.jsx";
import SubscriptionsView from "./views/SubscriptionsView.jsx";
import SlidePages from "../../common/SlidePages.jsx";
import SlideCollapse from "@libreloom/ui/components/common/SlideCollapse.jsx";

/** The bottom bar's three views; everything else is behind More. */
const BAR_VIEWS = ["mail", "people", "attachments"];

/** Tab order, so a view change slides the way the tab row reads. */
const VIEW_ORDER = ["mail", "people", "attachments", "subscriptions", "calendar", "storage", "left"];

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   status: Record<string, any>,
 *   settingsOpen?: boolean,
 *   onSettingsOpenChange?: (open: boolean) => void,
 *   searchInputRef?: { current: HTMLInputElement | null },
 *   initialMessageId?: number | null,
 * }} props
 */
export default function MailbakShell({
  file,
  canWrite = false,
  status,
  settingsOpen = false,
  onSettingsOpenChange,
  searchInputRef,
  initialMessageId = null,
}) {
  const isMdUp = useIsMdUp();
  const [view, setView] = useState("mail");
  const [selection, setSelection] = useState(
    /** @type {Record<string, any> | null} */ (
      initialMessageId != null ? { messageId: initialMessageId } : null
    ),
  );
  const [search, setSearch] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  // The phone menu's Settings item lives in MailbakEditor, which passes the
  // open state down; a shell rendered alone keeps its own.
  const [ownSettingsOpen, setOwnSettingsOpen] = useState(false);
  const settingsShown = onSettingsOpenChange ? settingsOpen : ownSettingsOpen;
  const setSettingsShown = onSettingsOpenChange || setOwnSettingsOpen;

  /** A plain tab pick: no jump, so the next view starts on its own filters. */
  const pickView = useCallback((nextView) => {
    setSettingsShown(false);
    setView(nextView);
    setSelection(null);
  }, [setSettingsShown]);

  /** A cross-view jump: the next view opens with what the link carried. */
  const goTo = useCallback((nextView, params = null) => {
    setSettingsShown(false);
    setView(nextView);
    setSelection(params || null);
  }, [setSettingsShown]);

  const handleSearch = useCallback((value) => {
    setSearch(value);
    if (!value) return;
    if (view !== "mail" || settingsShown) {
      setSettingsShown(false);
      setView("mail");
      setSelection(null);
    }
  }, [view, settingsShown, setSettingsShown]);

  const leftCount = Number(status?.counts?.left) || 0;

  let content;
  if (settingsShown) {
    content = (
      <SettingsView
        file={file}
        canWrite={canWrite}
        onBack={() => setSettingsShown(false)}
        goTo={goTo}
        status={status}
      />
    );
  } else if (view === "people") {
    content = (
      <PeopleView
        file={file}
        canWrite={canWrite}
        goTo={goTo}
        initialKey={selection?.key || null}
      />
    );
  } else if (view === "attachments") {
    content = (
      <AttachmentsView
        file={file}
        canWrite={canWrite}
        initialFrom={selection?.from || ""}
        goTo={goTo}
      />
    );
  } else if (view === "subscriptions") {
    content = <SubscriptionsView file={file} canWrite={canWrite} goTo={goTo} />;
  } else if (view === "calendar") {
    content = <CalendarView file={file} canWrite={canWrite} goTo={goTo} />;
  } else if (view === "storage") {
    content = <StorageView file={file} canWrite={canWrite} goTo={goTo} />;
  } else if (view === "left") {
    content = <LeftView file={file} canWrite={canWrite} />;
  } else {
    content = (
      <MailView
        file={file}
        canWrite={canWrite}
        search={search}
        params={selection}
        onOpenPerson={(addr) => goTo("people", { key: addr })}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3">
      <TopStrip
        status={status}
        search={search}
        onSearch={handleSearch}
        onSettings={() => setSettingsShown(!settingsShown)}
        inputRef={searchInputRef}
      />
      {isMdUp ? (
        <SlideCollapse show={!settingsShown} axis="y" gap="0.75rem">
          <ViewTabs view={view} onPick={pickView} leftCount={leftCount} />
        </SlideCollapse>
      ) : null}
      <SlidePages
        pageKey={settingsShown ? "settings" : view}
        position={settingsShown ? VIEW_ORDER.length : Math.max(0, VIEW_ORDER.indexOf(view))}
        bleed="calc(var(--spacing) * 3)"
        className="min-h-0 flex-1 grid-rows-[minmax(0,1fr)]"
        pageClassName="flex min-h-0 flex-col"
        innerClassName="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex min-h-0 flex-1">{content}</div>
      </SlidePages>
      {!isMdUp ? (
        <PhoneNav
          view={view}
          onPick={pickView}
          onMore={() => setMoreOpen(true)}
          moreActive={!settingsShown && !BAR_VIEWS.includes(view)}
        />
      ) : null}
      {!isMdUp ? (
        <MoreSheet
          open={moreOpen}
          onClose={() => setMoreOpen(false)}
          onPick={pickView}
          leftCount={leftCount}
        />
      ) : null}
    </div>
  );
}

MailbakShell.propTypes = {
  file: PropTypes.shape({
    driveId: PropTypes.string,
    path: PropTypes.string,
  }).isRequired,
  canWrite: PropTypes.bool,
  status: PropTypes.object.isRequired,
  settingsOpen: PropTypes.bool,
  onSettingsOpenChange: PropTypes.func,
  searchInputRef: PropTypes.shape({ current: PropTypes.any }),
  initialMessageId: PropTypes.number,
};
