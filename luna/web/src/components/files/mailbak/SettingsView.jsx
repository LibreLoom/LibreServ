// Settings for one email backup. Every control saves itself: the steps are the
// same components the wizard uses, with the settings card as the outer surface,
// so changing a folder or a switch is one small write, not a second wizard.
import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { ChevronLeft, Eraser, LogIn, Pause, RefreshCw, Save, ShieldOff, Wifi, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { apiErrorMessage } from "../../../lib/api.js";
import { checkAddress, putSettings, setCredentials, stopSyncing as stopSync } from "./api.js";
import { invalidateAll, useCompact, useSettings, useStorage } from "./queries.js";
import { formatAgo, formatBytes } from "./format.js";
import InsetRow from "./InsetRow.jsx";
import FoldersStep from "./steps/FoldersStep.jsx";
import ScheduleStep from "./steps/ScheduleStep.jsx";
import SearchStep from "./steps/SearchStep.jsx";
import SignInStep from "./steps/SignInStep.jsx";
import TestStep from "./steps/TestStep.jsx";

/** The keys GET and PUT /settings share, in one place for the save body. */
const SETTING_KEYS = ["folders", "schedule", "paused", "index_search", "index_ocr", "index_photos"];

const SIGNIN_LABELS = {
  app_password: "App password",
  microsoft: "Microsoft sign-in",
  password: "Password",
};

const SIGNIN_ACTIONS = {
  app_password: "Change app password",
  microsoft: "Sign in again",
  password: "Edit server details",
};

/** How long a change waits before its write, so two quick toggles are one save. */
const SAVE_DELAY_MS = 400;

/** The step components run here in settings mode; the const type keeps that literal. */
const SETTINGS_MODE = /** @type {"settings"} */ ("settings");

/**
 * The settings body, without the fields a separate route owns.
 * @param {Record<string, any>} settings
 */
function settingsBody(settings) {
  const body = {};
  for (const key of SETTING_KEYS) {
    if (settings[key] !== undefined) body[key] = settings[key];
  }
  return body;
}

/**
 * The credential body for PUT /setup/credentials. Microsoft's token was saved
 * by the device-code poll, so its body is empty; a generic server also sends
 * the fields the person may have edited.
 * @param {Record<string, any> | null} draft
 */
function credentialsBody(draft) {
  if (!draft) return {};
  if (draft.signin === "microsoft") return {};
  if (draft.signin === "password") {
    return {
      password: draft.password,
      host: draft.host,
      port: draft.port === "" || draft.port == null ? undefined : Number(draft.port),
      security: draft.security,
      username: draft.username,
      trust_fingerprint: draft.trust_fingerprint ?? undefined,
    };
  }
  return { password: draft.password };
}

/** The back arrow and the page title, shared by every state of the view.
 * @param {{ onBack?: () => void }} props
 */
function SettingsHeader({ onBack }) {
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="ghost"
        size="icon"
        surface="primary"
        aria-label="Back"
        onClick={onBack}
      >
        <ChevronLeft size={ICON_SIZE.lg} aria-hidden="true" />
      </Button>
      <h3 className="font-mono text-lg">Settings</h3>
    </div>
  );
}

SettingsHeader.propTypes = {
  onBack: PropTypes.func,
};

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite: boolean,
 *   onBack?: () => void,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 *   status?: Record<string, any>,
 * }} props
 */
export default function SettingsView({ file, canWrite, onBack, goTo, status }) {
  const settingsQuery = useSettings(file);
  // Only the file totals are shown here, so ask for the smallest grouping.
  const storageQuery = useStorage(file, "year");

  const rootClass = "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto";

  if (settingsQuery.isPending || storageQuery.isPending) {
    return (
      <div className={rootClass}>
        <SettingsHeader onBack={onBack} />
        <div className="flex min-h-[30vh] items-center justify-center">
          <Spinner size="md" decorative />
        </div>
      </div>
    );
  }

  const error = settingsQuery.error || storageQuery.error;
  if (error) {
    return (
      <div className={rootClass}>
        <SettingsHeader onBack={onBack} />
        <PageNotice variant="error">
          <p>{apiErrorMessage(error, "Could not load the settings.")}</p>
          <Button
            variant="outline"
            size="sm"
            surface="primary"
            onClick={() => {
              settingsQuery.refetch();
              storageQuery.refetch();
            }}
          >
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Retry
          </Button>
        </PageNotice>
      </div>
    );
  }

  return (
    <SettingsBody
      file={file}
      canWrite={canWrite}
      onBack={onBack}
      goTo={goTo}
      status={status}
      initialSettings={settingsQuery.data}
      storage={storageQuery.data}
    />
  );
}

SettingsView.propTypes = {
  file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
  canWrite: PropTypes.bool,
  onBack: PropTypes.func,
  goTo: PropTypes.func,
  status: PropTypes.object,
};

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite: boolean,
 *   onBack?: () => void,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 *   status?: Record<string, any>,
 *   initialSettings: Record<string, any>,
 *   storage: Record<string, any>,
 * }} props
 */
function SettingsBody({
  file,
  canWrite,
  onBack,
  goTo,
  status,
  initialSettings,
  storage,
}) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const compact = useCompact(file);
  const [draft, setDraft] = useState(initialSettings);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [connectionTestOnly, setConnectionTestOnly] = useState(false);
  const [connectionDraft, setConnectionDraft] = useState(null);
  const [connectionError, setConnectionError] = useState(null);
  const [savingConnection, setSavingConnection] = useState(false);
  const [signInValid, setSignInValid] = useState(false);
  const [connectionTested, setConnectionTested] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState(null);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const timerRef = useRef(null);
  /** The last body queued or sent, so a flush does not send it twice. */
  const savedRef = useRef("");
  const flushRef = useRef(() => {});

  const saveNow = useCallback(
    (body) => {
      const serialized = JSON.stringify(body);
      if (serialized === savedRef.current) return Promise.resolve();
      savedRef.current = serialized;
      return putSettings(file, body).then(() => invalidateAll(queryClient, file)).catch((err) => {
        savedRef.current = "";
        throw err;
      });
    },
    [file, queryClient],
  );

  const saveLater = useCallback(
    (next) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        saveNow(settingsBody(next)).catch((err) => {
          addToast({
            type: "error",
            message: "Could not save your settings.",
            description: apiErrorMessage(err, "Change it again to retry."),
          });
        });
      }, SAVE_DELAY_MS);
    },
    [addToast, saveNow],
  );

  const changeSettings = useCallback(
    (patch) => {
      const next = { ...draftRef.current, ...patch };
      draftRef.current = next;
      setDraft(next);
      saveLater(next);
    },
    [saveLater],
  );

  // Stop syncing and another tab both change `paused` on the server. Keep the
  // switch in step without discarding the other draft fields.
  useEffect(() => {
    const paused = initialSettings.paused === true;
    if (draftRef.current.paused === paused) return;
    const next = { ...draftRef.current, paused };
    draftRef.current = next;
    setDraft(next);
  }, [initialSettings.paused]);

  // Leaving the view must not drop the last toggle that is still waiting.
  flushRef.current = () => {
    if (!timerRef.current) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
    saveNow(settingsBody(draftRef.current)).catch((err) => {
      addToast({
        type: "error",
        message: "Could not save your settings.",
        description: apiErrorMessage(err, "Change it again in Settings."),
      });
    });
  };
  useEffect(() => () => flushRef.current(), []);

  const counts = status?.counts || {};
  const leftCount = Number(counts.left) || 0;
  const skippedCount = Number(counts.skipped) || 0;
  const reclaimable = Number(storage?.reclaimable_bytes) || 0;
  const isGmail = status?.provider === "gmail";
  const needsSignIn = status?.state === "reconnect";
  const needsAttention =
    !needsSignIn && status?.state !== "paused" && Boolean(status?.problem?.code);
  const signInAction = needsSignIn
    ? "Sign in again"
    : SIGNIN_ACTIONS[status?.signin] || SIGNIN_ACTIONS.app_password;

  const stepCtx = { file, canWrite, mode: SETTINGS_MODE, needsSignIn };
  const forgetCertificate = Boolean(
    status?.cert_fingerprint && connectionDraft?.trust_fingerprint === "",
  );
  const connectionReady =
    connectionDraft?.signin === "microsoft" ? signInValid : connectionTested;

  const openConnection = (testOnly = false) => {
    setConnectionError(null);
    setSignInValid(false);
    setConnectionTested(false);
    setConnectionTestOnly(testOnly);
    setConnectionDraft({
      address: status?.address || "",
      provider: status?.provider || "",
      provider_name: status?.provider_name || "",
      signin: status?.signin || "app_password",
      password: "",
      host: status?.host || "",
      port: status?.port ? String(status.port) : "",
      security: status?.security || "tls",
      username: status?.username || status?.address || "",
      trust_fingerprint: status?.cert_fingerprint || "",
    });
    setConnectionOpen(true);
    // The wizard gets the provider's help link and warning from the address
    // check. Fetch the same answer here so changing a password keeps them.
    if (!testOnly && status?.signin === "app_password" && status.address) {
      checkAddress(file, status.address)
        .then((answer) => {
          setConnectionDraft((current) =>
            current && !current.check
              ? { ...current, check: { ...answer, address: status.address } }
              : current,
          );
        })
        .catch(() => {});
    }
  };

  const closeConnection = () => {
    setConnectionOpen(false);
    setConnectionTestOnly(false);
    setConnectionError(null);
    setConnectionTested(false);
  };

  /** Any edit invalidates the last successful test. */
  const changeConnection = (patch) => {
    setConnectionTested(false);
    setConnectionError(null);
    setConnectionDraft((current) => ({ ...current, ...patch }));
  };

  const saveConnection = async () => {
    if (!connectionDraft) return;
    setSavingConnection(true);
    setConnectionError(null);
    try {
      await setCredentials(file, credentialsBody(connectionDraft));
      await invalidateAll(queryClient, file);
      addToast({
        type: "success",
        message:
          status?.cert_fingerprint && connectionDraft.trust_fingerprint === ""
            ? "Certificate forgotten."
            : "Signed in again.",
      });
      closeConnection();
    } catch (err) {
      setConnectionError(apiErrorMessage(err, "Could not save the sign-in."));
    } finally {
      setSavingConnection(false);
    }
  };

  const freeUp = () => {
    compact.mutate(undefined, {
      onSuccess: (answer) => {
        addToast({
          type: "success",
          message: "Free up space finished.",
          description: `Freed ${formatBytes(answer?.freed_bytes) || "0 B"}.`,
        });
      },
      onError: (err) => {
        addToast({
          type: "error",
          message: "Could not free up space.",
          description: apiErrorMessage(err, "Try again."),
        });
      },
    });
  };

  const closeStop = () => {
    setStopOpen(false);
    setStopError(null);
  };

  const stopNow = async () => {
    setStopping(true);
    setStopError(null);
    try {
      await stopSync(file);
      // A queued settings save must not send the old `paused: false` and
      // resume the backup right after Stop.
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const next = { ...draftRef.current, paused: true };
      draftRef.current = next;
      setDraft(next);
      await invalidateAll(queryClient, file);
      addToast({ type: "success", message: "Stopped syncing." });
      closeStop();
    } catch (err) {
      setStopError(apiErrorMessage(err, "Could not stop syncing."));
    } finally {
      setStopping(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
      <SettingsHeader onBack={onBack} />

      <div className="grid gap-3 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <SettingsCard title="Account" index={0}>
            <div className="space-y-3">
              <Card surface="primary" padding={false}>
                <InsetRow label={status?.address || "This backup"}>
                  <Pill
                    variant={
                      needsSignIn
                        ? "warning"
                        : status?.state === "paused"
                          ? "muted"
                          : needsAttention
                            ? "warning"
                            : "success"
                    }
                  >
                    {needsSignIn
                      ? "Needs sign-in"
                      : status?.state === "paused"
                        ? "Paused"
                        : needsAttention
                          ? "Needs attention"
                          : "Connected"}
                  </Pill>
                </InsetRow>
                {needsAttention && status?.problem?.message ? (
                  <InsetRow label="Problem">{status.problem.message}</InsetRow>
                ) : null}
                <InsetRow label="Provider">{status?.provider_name || "Unknown"}</InsetRow>
                {status?.provider === "generic" && status?.host ? (
                  <InsetRow label="Server">
                    <InfoHint
                      surface="primary"
                      content={`${status.host}${status.port ? `:${status.port}` : ""}`}
                      label="Server address"
                    />
                  </InsetRow>
                ) : null}
                <InsetRow label="Sign-in">
                  {SIGNIN_LABELS[status?.signin] || SIGNIN_LABELS.app_password}
                </InsetRow>
                <InsetRow label="Last successful check" hideDivider={!canWrite}>
                  {status?.last_sync_at ? formatAgo(status.last_sync_at) : "Not yet"}
                </InsetRow>
                {canWrite && (
                  <div className="flex flex-wrap justify-end gap-2 px-4 py-3">
                    <Button
                      variant="outline"
                      size="sm"
                      surface="primary"
                      onClick={() => openConnection(true)}
                    >
                      <Wifi size={ICON_SIZE.sm} aria-hidden="true" />
                      Test connection
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      surface="primary"
                      onClick={() => openConnection(false)}
                    >
                      <LogIn size={ICON_SIZE.sm} aria-hidden="true" />
                      {signInAction}
                    </Button>
                  </div>
                )}
              </Card>
              {isGmail && (
                <p className="text-sm">
                  Google can stop allowing app passwords. If it does, Luna asks you to sign in
                  another way.
                </p>
              )}
            </div>
          </SettingsCard>

          <SettingsCard title="Folders" index={1}>
            <FoldersStep value={draft} onChange={changeSettings} ctx={stepCtx} />
          </SettingsCard>

          <SettingsCard title="Schedule" index={2}>
            <ScheduleStep value={draft} onChange={changeSettings} ctx={stepCtx} />
          </SettingsCard>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <SettingsCard title="Search and Photos" index={3}>
            <SearchStep value={draft} onChange={changeSettings} ctx={stepCtx} />
          </SettingsCard>

          <SettingsCard title="Backup file" index={4}>
            <Card surface="primary" padding={false}>
              <InsetRow label="Size">{formatBytes(storage?.file_bytes)}</InsetRow>
              <InsetRow label="Messages">
                {(Number(counts.messages) || 0).toLocaleString()}
              </InsetRow>
              <InsetRow label="Attachments">
                {(Number(counts.attachments) || 0).toLocaleString()}
              </InsetRow>
              <InsetRow label="Moved or deleted">
                {typeof goTo === "function" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    surface="primary"
                    onClick={() => goTo("left")}
                  >
                    {leftCount.toLocaleString()}
                  </Button>
                ) : (
                  leftCount.toLocaleString()
                )}
              </InsetRow>
              {skippedCount > 0 ? (
                <InsetRow label="Too large to back up">
                  <span className="flex items-center gap-2">
                    <span>{skippedCount.toLocaleString()}</span>
                    <InfoHint
                      surface="primary"
                      content="Luna skips single messages over 64 MB. They are still in your email account."
                    />
                  </span>
                </InsetRow>
              ) : null}
              <InsetRow label="Deleted, not yet freed" hideDivider>
                <span className="flex items-center gap-3">
                  <span>{formatBytes(reclaimable)}</span>
                  {canWrite && reclaimable > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      surface="primary"
                      loading={compact.isPending}
                      onClick={freeUp}
                    >
                      <Eraser size={ICON_SIZE.sm} aria-hidden="true" />
                      Free up space
                    </Button>
                  )}
                </span>
              </InsetRow>
            </Card>
          </SettingsCard>

          <SettingsCard title="Stop syncing" index={5}>
            <div className="space-y-3">
              <p className="text-sm">
                Luna forgets the password and stops checking. Your backed-up mail stays in the
                file.
              </p>
              {canWrite && (
                <Button variant="accent" size="sm" onClick={() => setStopOpen(true)}>
                  <Pause size={ICON_SIZE.sm} aria-hidden="true" />
                  Stop syncing
                </Button>
              )}
            </div>
          </SettingsCard>
        </div>
      </div>

      <ModalCard
        open={connectionOpen}
        onClose={closeConnection}
        title={connectionTestOnly ? "Test connection" : "Sign in"}
        overlayClassName={NESTED_OVERLAY_CLASS}
        footer={
          connectionTestOnly ? (
            <div className="flex justify-end">
              <Button variant="outline" onClick={closeConnection}>
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Close
              </Button>
            </div>
          ) : (
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={closeConnection} disabled={savingConnection}>
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Cancel
              </Button>
              <Button
                onClick={saveConnection}
                loading={savingConnection}
                disabled={!connectionReady && !forgetCertificate}
              >
                <Save size={ICON_SIZE.sm} aria-hidden="true" />
                Save
              </Button>
            </div>
          )
        }
      >
        {connectionDraft && connectionTestOnly ? (
          <TestStep
            value={connectionDraft}
            onChange={changeConnection}
            ctx={{ ...stepCtx, autoTest: true, allowTrust: false }}
          />
        ) : connectionDraft ? (
          <div className="space-y-4">
            <SignInStep
              value={connectionDraft}
              onChange={changeConnection}
              ctx={{ ...stepCtx, onValid: setSignInValid }}
            />
            <TestStep
              value={connectionDraft}
              onChange={changeConnection}
              ctx={{ ...stepCtx, onValid: setConnectionTested }}
            />
            {connectionDraft.trust_fingerprint && (
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm">This backup trusts one saved certificate.</p>
                <Button
                  variant="outline"
                  size="sm"
                  surface="secondary"
                  onClick={() =>
                    setConnectionDraft((current) => ({ ...current, trust_fingerprint: "" }))
                  }
                >
                  <ShieldOff size={ICON_SIZE.sm} aria-hidden="true" />
                  Forget certificate
                </Button>
              </div>
            )}
            {connectionError && (
              <InlineError surface="secondary">{connectionError}</InlineError>
            )}
          </div>
        ) : null}
      </ModalCard>

      <ConfirmModal
        open={stopOpen}
        onClose={closeStop}
        onConfirm={stopNow}
        loading={stopping}
        variant="danger"
        overlayClassName={NESTED_OVERLAY_CLASS}
        title="Stop syncing?"
        confirmLabel="Stop syncing"
        error={stopError}
      >
        Luna forgets the saved password and stops checking this account. Your backed-up mail stays in
        the file.
      </ConfirmModal>
    </div>
  );
}

SettingsBody.propTypes = {
  file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
  canWrite: PropTypes.bool,
  onBack: PropTypes.func,
  goTo: PropTypes.func,
  status: PropTypes.object,
  initialSettings: PropTypes.object.isRequired,
  storage: PropTypes.object,
};
