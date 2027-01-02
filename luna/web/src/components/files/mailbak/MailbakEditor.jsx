// The email backup editor FileViewer mounts. It picks the screen from the
// backup's state (the setup wizard or the shell), owns the frame's save
// contract (Save commits the staged deletes) and gives the phone's three-dot
// menu its Settings and Sync now items.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Settings } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { apiErrorMessage } from "../../../lib/api.js";
import EditorLoadingScreen from "../EditorLoadingScreen.jsx";
import { commitDeletes } from "./api.js";
import { invalidateAll, useDeletes, useSetupProgress, useStatus, useSyncNow } from "./queries.js";
import MailbakShell from "./MailbakShell.jsx";
import Wizard from "./Wizard.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * @param {{
 *   driveId: string,
 *   path: string,
 *   name?: string,
 *   canWrite?: boolean,
 *   onSaved?: () => void,
 *   onRegisterSave: (save: (() => Promise<unknown>) | null) => void,
 *   onSaveStateChange: (hasUnsaved: boolean) => void,
 *   onMenuItems?: (items: Array<{
 *     value: string,
 *     label: string,
 *     icon?: import("react").ElementType,
 *     note?: string,
 *     sub?: string,
 *     disabled?: boolean,
 *     onSelect: () => void,
 *   }>) => void,
 *   initialMessageId?: number | null,
 * }} props
 */
export default function MailbakEditor({
  driveId,
  path,
  name = "",
  canWrite = true,
  onSaved,
  onRegisterSave,
  onSaveStateChange,
  onMenuItems,
  initialMessageId = null,
}) {
  const file = useMemo(() => ({ driveId, path }), [driveId, path]);
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const statusQuery = useStatus(file);
  const deletesQuery = useDeletes(file);
  const { mutate: startSync } = useSyncNow(file);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const searchInputRef = useRef(/** @type {HTMLInputElement | null} */ (null));

  const status = statusQuery.data;
  const state = status?.state;
  // The shell is the screen once setup is finished, even when the saved
  // sign-in is gone: the mail already in the file is still readable, and
  // Settings offers the way to sign in again.
  const ready = state === "ready" || state === "paused" || state === "reconnect";
  const pendingDeletes = Number(deletesQuery.data?.count) || 0;
  const running = Boolean(status?.running);
  const setupProgress = useSetupProgress(file, canWrite && state === "setup");

  // A backup that goes back to setup leaves Settings; when setup finishes,
  // the shell opens on the last view instead of Settings.
  if (!ready && settingsOpen) setSettingsOpen(false);

  // Save commits what is staged: the frame's Save button is the only one.
  const save = useCallback(async () => {
    await commitDeletes(file);
    await invalidateAll(queryClient, file);
    onSaveStateChange(false);
    onSaved?.();
    return true;
  }, [file, queryClient, onSaveStateChange, onSaved]);

  // A save is offered once setup is finished, including while paused or
  // signed out: those backups still stage and commit deletes locally.
  useEffect(() => {
    if (!canWrite || !ready) {
      onRegisterSave(null);
      return undefined;
    }
    onRegisterSave(save);
    return () => onRegisterSave(null);
  }, [canWrite, ready, save, onRegisterSave]);

  // The staged-delete count is the dirty state: the frame's Save turns solid
  // while something waits to be removed.
  useEffect(() => {
    onSaveStateChange(pendingDeletes > 0);
  }, [pendingDeletes, onSaveStateChange]);

  useShortcut("Mod+k", () => searchInputRef.current?.focus(), {
    label: "Search this backup",
    group: "General",
    enabled: ready,
  });

  // The frame's topbar already has Share, Save and Close; the backup puts its
  // two actions in the three-dot menu beside them. Settings is there for
  // Read-only people too.
  const menuItems = useMemo(() => {
    if (!ready) return [];
    return [
      {
        value: "settings",
        label: "Settings",
        icon: Settings,
        onSelect: () => setSettingsOpen(true),
      },
      ...(canWrite ? [{
        value: "sync",
        label: "Sync now",
        icon: RefreshCw,
        disabled: running || state === "reconnect",
        note: state === "reconnect" ? "Sign in first" : undefined,
        onSelect: () => startSync(undefined, {
          onError: (error) => addToast({
            type: "error",
            message: "Couldn't start a sync.",
            description: apiErrorMessage(error, "Try again."),
          }),
        }),
      }] : []),
    ];
  }, [ready, canWrite, running, state, startSync, addToast]);

  useEffect(() => {
    onMenuItems?.(menuItems);
  }, [menuItems, onMenuItems]);
  useEffect(() => () => onMenuItems?.([]), [onMenuItems]);

  if (
    statusQuery.isPending ||
    (state === "setup" &&
      canWrite &&
      (setupProgress.isPending || setupProgress.isFetching))
  ) {
    return <EditorLoadingScreen label={`Opening ${name}`} />;
  }

  if (statusQuery.isError) {
    // A backup that has not been set up (a brand-new empty file: Luna
    // answers before its tables exist) opens the wizard, not an error. The
    // wizard is the way to set it up; a notice telling the person to do it
    // would leave them nowhere to go.
    if (statusQuery.error && "code" in statusQuery.error && statusQuery.error.code === "not_set_up") {
      return <Wizard file={file} canWrite={canWrite} />;
    }
    return (
      <div className="p-3">
        <PageNotice variant="error">
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1">
              {apiErrorMessage(statusQuery.error, "Couldn't open this email backup.")}
            </p>
            <Button
              variant="outline"
              surface="primary"
              size="sm"
              onClick={() => statusQuery.refetch()}
            >
              <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
              Retry
            </Button>
          </div>
        </PageNotice>
      </div>
    );
  }

  if (state === "setup") {
    return (
      <Wizard
        file={file}
        canWrite={canWrite}
        initialProgress={setupProgress.data}
      />
    );
  }

  return (
    <MailbakShell
      key={initialMessageId ?? "no-message"}
      file={file}
      canWrite={canWrite}
      status={status}
      settingsOpen={settingsOpen}
      onSettingsOpenChange={setSettingsOpen}
      searchInputRef={searchInputRef}
      initialMessageId={initialMessageId}
    />
  );
}

MailbakEditor.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  name: PropTypes.string,
  canWrite: PropTypes.bool,
  onSaved: PropTypes.func,
  onRegisterSave: PropTypes.func.isRequired,
  onSaveStateChange: PropTypes.func.isRequired,
  onMenuItems: PropTypes.func,
  initialMessageId: PropTypes.number,
};
