import { Children, isValidElement, useId, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle,
  Download,
  ExternalLink,
  Info,
  RefreshCw,
  X,
} from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { getJson, postJson, putJson, apiErrorMessage } from "../../../lib/api";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import useReloadWhenLunaIsBack from "../../../hooks/useReloadWhenLunaIsBack.js";
import { useUpdateDelay } from "../../../hooks/useUpdateDelay.js";
import { softwareUpdatesRefetchInterval } from "../../../hooks/useSoftwareUpdates.jsx";

/** Number of bullet items shown in release notes before folding the rest. */
const VISIBLE_CHANGES_LIMIT = 25;

/**
 * Release notes list that folds long changelogs behind an inline link-style button.
 * @param {import("react").HTMLAttributes<HTMLUListElement> & { node?: unknown }} props
 */
function CollapsibleChangesList({ children, node: _node, ...props }) {
  const [expanded, setExpanded] = useState(false);
  const overflowId = useId();
  const items = Children.toArray(children).filter(isValidElement);

  if (items.length <= VISIBLE_CHANGES_LIMIT) {
    return (
      <ul className="list-disc list-inside mb-3 ml-4 last:mb-0" {...props}>
        {children}
      </ul>
    );
  }

  const visible = items.slice(0, VISIBLE_CHANGES_LIMIT);
  const overflow = items.slice(VISIBLE_CHANGES_LIMIT);
  const remaining = overflow.length;
  const moreLabel = remaining === 1 ? "…and 1 more change" : `…and ${remaining} more changes`;

  return (
    <div className="mb-3 last:mb-0">
      <ul className="list-disc list-inside ml-4" {...props}>
        {visible}
      </ul>
      <div
        id={overflowId}
        className="m-expand"
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded || undefined}
        inert={!expanded || undefined}
      >
        <div className="min-h-0">
          <ul className="list-disc list-inside ml-4" {...props}>
            {overflow}
          </ul>
        </div>
      </div>
      <ul className="list-disc list-inside ml-4">
        <li className={expanded ? "list-none mb-1 text-secondary" : "mb-1 text-secondary"}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={overflowId}
            onClick={() => {
              haptic("light");
              setExpanded((open) => !open);
            }}
            className="inline-block text-secondary underline decoration-accent underline-offset-2 hover:decoration-current cursor-pointer m-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
          >
            {expanded ? "Show fewer" : moreLabel}
          </button>
        </li>
      </ul>
    </div>
  );
}

const RELEASE_NOTES_COMPONENTS = {
  h1: (props) => (
    <h1
      className="text-3xl font-mono font-normal mb-3 mt-0 first:mt-0 text-secondary"
      {...props}
    />
  ),
  h2: (props) => (
    <h2
      className="text-2xl font-mono font-normal mb-3 mt-3 first:mt-0 text-secondary"
      {...props}
    />
  ),
  h3: (props) => (
    <h3
      className="text-xl font-mono font-normal mb-2 mt-2 first:mt-0 text-secondary"
      {...props}
    />
  ),
  p: (props) => <p className="mb-3 last:mb-0 text-secondary" {...props} />,
  ul: CollapsibleChangesList,
  ol: (props) => (
    <ol className="list-decimal list-inside mb-3 ml-4 last:mb-0" {...props} />
  ),
  li: (props) => <li className="mb-1 text-secondary" {...props} />,
  a: (props) => <a className="link-accent-card" {...props} />,
};

export default function SystemUpdatesCard({ index = 0 }) {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [showReleaseNotesModal, setShowReleaseNotesModal] = useState(false);
  const [checkMessage, setCheckMessage] = useState(null);
  const [retrying, setRetrying] = useState(false);
  // "installing" while lunad downloads and installs; "restarting" once it has answered and is going down.
  const [phase, setPhase] = useState(/** @type {null | "installing" | "restarting"} */ (null));
  const installRequested = useRef(false);
  const delay = useUpdateDelay();

  const updates = useQuery({
    queryKey: ["system-updates"],
    queryFn: ({ signal }) => getJson("/api/v1/system/updates", { signal }),
    // While an install runs (even one started before a page refresh), keep asking.
    // Near the planned window, check often enough to show it starting.
    refetchInterval: (query) => softwareUpdatesRefetchInterval(query.state.data),
  });
  // A page opened mid-install has no `phase`; lunad's `applying` flag stands in for it.
  const serverInstalling = Boolean(updates.data?.applying);
  const autoInstalling = updates.data?.schedule?.status === "installing";
  useReloadWhenLunaIsBack(phase === "restarting" || serverInstalling, {
    giveUp: phase === "restarting",
    targetVersion: serverInstalling || autoInstalling ? updates.data?.latest_version || "" : "",
  });

  const check = useMutation({
    mutationFn: async () => {
      await queryClient.cancelQueries({ queryKey: ["system-updates"], exact: true });
      return getJson("/api/v1/system/updates?force=true");
    },
    onSuccess: async (data) => {
      await queryClient.cancelQueries({ queryKey: ["system-updates"], exact: true });
      queryClient.setQueryData(["system-updates"], data);
      addToast({
        type: data.update_available ? "success" : "info",
        message: data.update_available
          ? `Version ${data.latest_version} is ready to install.`
          : "You're running the latest Luna software.",
      });
    },
    onError: (err) => {
      setCheckMessage(apiErrorMessage(err, "Couldn't check for updates. Try again."));
    },
  });

  const afterInstall = () => {
    // Luna restarts a moment after answering. Keep the status up and reload once it is back.
    setPhase("restarting");
  };

  const installFailed = (err) => {
    installRequested.current = false;
    setPhase(null);
    queryClient.invalidateQueries({ queryKey: ["system-updates"] });
    addToast({
      type: "error",
      message: "Luna couldn't install the update.",
      description: apiErrorMessage(err),
    });
  };

  const apply = useMutation({
    mutationFn: () => postJson("/api/v1/system/updates/apply", {}),
    onMutate: () => {
      setShowUpdateModal(false);
      setPhase("installing");
    },
    onSuccess: afterInstall,
    onError: installFailed,
  });

  const automatic = useMutation({
    mutationFn: (/** @type {boolean} */ enabled) =>
      putJson("/api/v1/system/updates/automatic", { enabled }),
    onSuccess: (data, enabled) => {
      queryClient.setQueryData(["system-updates"], (/** @type {any} */ old) => (old ? { ...old, ...data } : data));
      queryClient.invalidateQueries({ queryKey: ["system-updates"] });
      addToast({
        type: "success",
        message: enabled ? "Automatic updates are on." : "Automatic updates are off.",
      });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: "Luna couldn't save automatic updates.",
        description: apiErrorMessage(err, "Try again."),
      });
    },
  });

  const skipVersion = useMutation({
    mutationFn: () => postJson("/api/v1/system/updates/skip", {}),
    onSuccess: (data) => {
      queryClient.setQueryData(["system-updates"], (/** @type {any} */ old) =>
        old ? { ...old, ...data } : data,
      );
      queryClient.invalidateQueries({ queryKey: ["system-updates"] });
      addToast({ type: "success", message: "Luna won't install this version automatically." });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: "Luna couldn't skip this update.",
        description: apiErrorMessage(err, "Try again."),
      });
    },
  });

  // Forget the failed system update so it is offered again, then install it.
  const retry = useMutation({
    mutationFn: async () => {
      await postJson("/api/v1/system/updates/os-failed/clear", {});
      return postJson("/api/v1/system/updates/apply", {});
    },
    onMutate: () => {
      setShowUpdateModal(false);
      setRetrying(false);
      setPhase("installing");
    },
    onSuccess: afterInstall,
    onError: installFailed,
  });

  // Dismiss the warning about the failed system update without installing anything.
  const dismissFailed = useMutation({
    mutationFn: () => postJson("/api/v1/system/updates/os-failed/clear", {}),
    onSuccess: () => {
      queryClient.setQueryData(["system-updates"], (/** @type {any} */ old) =>
        old ? { ...old, os_update_failed: null } : old,
      );
      queryClient.invalidateQueries({ queryKey: ["system-updates"] });
      addToast({ type: "success", message: "Warning dismissed." });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: "Luna couldn't dismiss the warning.",
        description: apiErrorMessage(err),
      });
    },
  });

  const checkForUpdates = () => {
    if (check.isPending || installRequested.current) return;
    setCheckMessage(null);
    check.mutate();
  };

  const updateInfo = updates.data;
  const error = updates.isError && !updateInfo
    ? apiErrorMessage(updates.error, "Couldn't check for updates. Try again.")
    : check.isError
      ? apiErrorMessage(check.error, "Couldn't check for updates. Try again.")
      : null;
  const checking = check.isPending || (updates.isLoading && !updateInfo);
  const updating = phase != null || apply.isPending || retry.isPending || serverInstalling;
  const failedUpdate = updateInfo?.os_update_failed;
  const automaticOn = updateInfo ? updateInfo.automatic !== false : true;
  const automaticKnown = Boolean(updateInfo);
  const quiet = updateInfo?.quiet_hours;
  const schedule = updateInfo?.schedule;
  const autoFailed = schedule?.status === "failed";
  const autoSkipped = schedule?.status === "skipped";
  const quietLabel = schedule?.window_label || quiet?.label;
  const quietLearned = quiet?.learned;

  const getVersionDisplay = () => {
    if (!updateInfo) return "…";
    return updateInfo.current_version || "Unknown";
  };

  const hasUpdate = updateInfo?.update_available;
  // The offer may be the build of a source the Admin just switched Luna to, in
  // which case it is the first thing to install, not an upgrade.
  const fromNewSource = updateInfo?.from_new_source === true;
  const olderThanRunning = updateInfo?.feed_is_newer === false;
  const isUpToDate = updateInfo && !hasUpdate;
  // A failed check shows its own error; "Not checked yet" would be untrue.
  const notChecked = !updateInfo && !updates.isLoading && !updates.isError;

  return (
    <div data-slot="system-updates-card">
      <SettingsCard icon={Download} title="System updates" padding={false} index={index} noHeightAnim={false}>
        {automaticKnown && (
          <SettingsRow
            label="Install updates automatically"
            description={
              automaticOn
                ? "Luna installs updates during quiet hours and waits while someone is using it."
                : "Turn this on to let Luna install updates during quiet hours."
            }
          >
            <Toggle
              checked={automaticOn}
              onChange={(next) => {
                if (!automatic.isPending) automatic.mutate(next);
              }}
              disabled={!automaticKnown || automatic.isPending || updating}
              ariaLabel="Install updates automatically"
              iconOn={CheckCircle}
              iconOff={Download}
            />
          </SettingsRow>
        )}
        {automaticKnown && quiet && quietLabel && (
          <SettingsRow
            label="Quiet hours"
            description={
              quietLearned
                ? "Luna picked these hours from recent use."
                : "Luna is still learning when this Luna is quiet, so it uses this time for now."
            }
          >
            <InlinePill>{quietLabel}</InlinePill>
          </SettingsRow>
        )}
        {automaticKnown && automaticOn && hasUpdate && schedule && !autoFailed && !autoSkipped && (
          <SettingsRow
            stack
            label="Next update"
            description={
              updating || schedule.status === "installing"
                ? "Luna is installing the update now."
                : schedule.status === "waiting"
                  ? `Waiting for a quiet moment during ${schedule.window_label}.`
                  : `Will install on ${schedule.scheduled_label}. Luna waits if someone is using it.`
            }
          >
            {!updating && schedule.status !== "installing" && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => delay.mutate()}
                loading={delay.isPending}
                disabled={updating}
                tooltip="Moves the update to the next quiet window."
              >
                <CalendarClock size={ICON_SIZE.sm} aria-hidden="true" />
                Delay one window
              </Button>
            )}
          </SettingsRow>
        )}
        <div className="px-5 py-5">
          <div className="flex items-start justify-between gap-4 mb-4">
            <div className="flex-1">
              <div className="text-sm mb-1">Current version</div>
              <div className="text-lg font-mono text-primary">
                {getVersionDisplay()}
              </div>
            </div>
            <Button
              variant="primary"
              onClick={checkForUpdates}
              disabled={updating}
              loading={checking}
              className="min-w-[160px]"
            >
              {checking ? (
                "Checking…"
              ) : (
                <>
                  <RefreshCw size={ICON_SIZE.md} aria-hidden="true" />
                  Check for updates
                </>
              )}
            </Button>
          </div>

          <div className="flex items-center gap-3 mb-4">
            <div className="text-sm">Status:</div>
            {notChecked && (
              <span className="m-late inline-flex items-center gap-1.5 px-3 py-1 rounded-chip text-xs font-medium surface-primary">
                <Info size={ICON_SIZE.xs} aria-hidden="true" />
                Not checked yet
              </span>
            )}
            {isUpToDate && (
              <span className="m-late inline-flex items-center gap-1.5 px-3 py-1 rounded-chip text-xs font-medium bg-success/20 border-2 border-success/30 text-primary">
                <CheckCircle size={ICON_SIZE.xs} aria-hidden="true" />
                Up to date
              </span>
            )}
            {hasUpdate && (
              <span className="m-late inline-flex items-center gap-1.5 px-3 py-1 rounded-chip text-xs font-medium bg-warning/20 border-2 border-warning/30 text-primary">
                <AlertCircle size={ICON_SIZE.xs} aria-hidden="true" />
                {automaticOn && schedule && !autoFailed && !autoSkipped
                  ? updating || schedule.status === "installing"
                    ? `${updateInfo.latest_version} installing`
                    : schedule.status === "waiting"
                      ? `${updateInfo.latest_version} waiting`
                      : `${updateInfo.latest_version} scheduled`
                  : `${updateInfo.latest_version} available`}
              </span>
            )}
          </div>

          {hasUpdate && fromNewSource && (
            <p className="m-late mb-4 text-sm">
              You changed where Luna gets its updates. This is the version from that source.
              {olderThanRunning ? " It is older than the version Luna runs now." : ""}
            </p>
          )}

          {autoFailed && (
            <PageNotice variant="warning" className="mb-4">
              <div className="space-y-3">
                <p>
                  Luna couldn&apos;t install this update automatically. It won&apos;t try this
                  version again unless you ask it to.
                </p>
                {schedule?.error && <p className="text-sm">{schedule.error}</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    surface="primary"
                    onClick={() => {
                      setRetrying(true);
                      setShowUpdateModal(true);
                    }}
                    disabled={updating}
                  >
                    <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                    Try again
                  </Button>
                  <Button
                    variant="outline"
                    surface="primary"
                    onClick={() => skipVersion.mutate()}
                    loading={skipVersion.isPending}
                    disabled={updating}
                  >
                    <X size={ICON_SIZE.sm} aria-hidden="true" />
                    Skip this version
                  </Button>
                </div>
              </div>
            </PageNotice>
          )}

          {failedUpdate && (
            <PageNotice variant="warning" className="mb-4">
              <div className="space-y-3">
                <p>
                  The last system update didn&apos;t start, so Luna went back to the previous
                  version.
                  {failedUpdate.version && (
                    <>
                      {" "}
                      Version <InlinePill>{failedUpdate.version}</InlinePill> wasn&apos;t installed.
                    </>
                  )}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    surface="primary"
                    tooltip="Installs the same update again and restarts Luna."
                    onClick={() => {
                      setRetrying(true);
                      setShowUpdateModal(true);
                    }}
                    disabled={updating}
                  >
                    {/* Same dotted-underline affordance as a TermHint: the
                        explanation hangs off this label, not a separate ⓘ. */}
                    <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                    <span className="underline decoration-dotted decoration-2 underline-offset-4">
                      Try again
                    </span>
                  </Button>
                  <Button
                    variant="outline"
                    surface="primary"
                    onClick={() => dismissFailed.mutate()}
                    loading={dismissFailed.isPending}
                    disabled={updating}
                  >
                    <X size={ICON_SIZE.sm} aria-hidden="true" />
                    Dismiss
                  </Button>
                </div>
              </div>
            </PageNotice>
          )}

          {checkMessage && !error && (
            <p className="m-late mb-4 text-sm" role="status">
              {checkMessage}
            </p>
          )}

          {error && (
            <div className="m-late mb-4 p-3 bg-error/20 border-2 border-error/30 rounded-large-element">
              <div className="flex items-start gap-2">
                <AlertCircle size={ICON_SIZE.md} className="text-error flex-shrink-0 mt-0.5" aria-hidden="true" />
                <span className="text-sm text-error">{error}</span>
              </div>
            </div>
          )}

          {updating && (
              <div
                role="status"
                data-slot="update-installing"
                className="m-late mb-4 flex items-center gap-3 rounded-large-element surface-primary p-4"
              >
                <Spinner decorative size="md" className="shrink-0" />
                <p className="text-sm">
                  {phase != null
                    ? "Installing the update. Luna will restart in a moment."
                    : "Installing update…"}
                </p>
              </div>
          )}

          {hasUpdate && (
            <div className="m-late space-y-3">
              <Button
                variant="primary"
                onClick={() => setShowReleaseNotesModal(true)}
                fullWidth
                className="justify-center font-sans"
              >
                <ExternalLink size={ICON_SIZE.md} aria-hidden="true" />
                {olderThanRunning ? "See what's in" : "See what's new in"} {updateInfo.latest_version}
              </Button>

              {!updating && (
                <Button
                  variant="primary"
                  onClick={() => {
                    setRetrying(false);
                    setShowUpdateModal(true);
                  }}
                  fullWidth
                >
                  <Download size={ICON_SIZE.md} aria-hidden="true" />
                  Update now
                </Button>
              )}

              <div className="flex flex-wrap gap-2">
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-pill text-xs surface-primary">
                  <Info size={ICON_SIZE.xs} aria-hidden="true" />
                  Luna restarts after an update
                </div>
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-pill text-xs surface-primary">
                  <CheckCircle size={ICON_SIZE.xs} aria-hidden="true" />
                  Your files stay put
                </div>
              </div>
            </div>
          )}

          {automaticKnown && (
            <p className="mt-4 text-sm">
              {automaticOn
                ? "Luna installs updates automatically during quiet hours. You can still install one now."
                : "Luna only installs updates when you tell it to."}
            </p>
          )}
        </div>
      </SettingsCard>

      <ConfirmModal
        open={showUpdateModal}
        onClose={() => {
          setShowUpdateModal(false);
          setRetrying(false);
        }}
        onConfirm={() => {
          if (installRequested.current || serverInstalling) return;
          installRequested.current = true;
          if (retrying) retry.mutate();
          else apply.mutate();
        }}
        icon={Download}
        title={retrying ? "Try the update again" : "Install update"}
        message={
          retrying
            ? "Luna will install the update again and restart. Your files stay put."
            : updateInfo
            ? fromNewSource
              ? `Luna will download version ${updateInfo.latest_version} from the source you set, install it, and restart. Your files stay put.`
              : `Luna will download version ${updateInfo.latest_version}, install it, and restart. Your files stay put.`
            : "Install the available update?"
        }
        variant="warning"
        confirmLabel={retrying ? "Try again" : "Update"}
        confirmIcon={Download}
        loading={updating}
      />

      <ModalCard
          open={showReleaseNotesModal}
          title={`${olderThanRunning ? "What's in" : "What's new in"} ${updateInfo?.latest_version}`}
          onClose={() => setShowReleaseNotesModal(false)}
          size="lg"
        >
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="overflow-y-auto flex-1 px-1">
              <div className="surface-primary rounded-large-element px-5 py-3">
                <ReactMarkdown
                  rehypePlugins={[rehypeSanitize]}
                  components={RELEASE_NOTES_COMPONENTS}
                >
                  {updateInfo?.release_notes || "No release notes for this version."}
                </ReactMarkdown>
              </div>
            </div>
          </div>
      </ModalCard>
    </div>
  );
}
