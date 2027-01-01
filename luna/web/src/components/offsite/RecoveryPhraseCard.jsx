import { Suspense, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, KeyRound, Trash2, Upload } from "lucide-react";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import LinearProgress from "@libreloom/ui/components/common/LinearProgress.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useOptionalAuth } from "../../context/AuthContext";
import { apiErrorMessage, deleteJson } from "../../lib/api";
import { movingPercent } from "../../lib/movingPercent.js";
import {
  getPhraseStatus,
  PHRASE_CHECKED_TOAST,
  PHRASE_QUERY_KEY,
  replaceErrorMessage,
} from "../../lib/offsitePhraseStatus.js";
import lazyWithPreload from "../../lib/lazyWithPreload.js";

// The dialogs and the key-derivation module are only needed once someone
// checks, sets up, or changes the phrase. The card itself just shows status.
const loadPhrase = () => import("../../lib/offsitePhrase.js");
const PhraseReplaceFlow = lazyWithPreload(() => import("./PhraseReplaceFlow.jsx"));
const PhraseSetupModal = lazyWithPreload(() => import("./PhraseSetupModal.jsx"));
const RecoveryPhraseCheck = lazyWithPreload(() => import("./RecoveryPhraseCheck.jsx"));

/** How often the card asks for status while Luna re-seals backups to the new phrase. */
const RESEAL_POLL_MS = 5000;

/** "About 2 hours left" from a number of seconds. Empty when there is no useful estimate. */
function etaText(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 2) return "Less than a minute left";
  if (minutes < 60) return `About ${minutes} minutes left`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `About ${hours} ${hours === 1 ? "hour" : "hours"} left`;
  const days = Math.ceil(hours / 24);
  return `About ${days} days left`;
}

/**
 * Watches the percent across status polls and turns it into time left. The
 * backend only knows how much is left, not how fast it goes, so the estimate
 * appears once the percent has actually moved; before that there is none.
 */
function useMoveEta(pct) {
  const [eta, setEta] = useState("");
  const samples = useRef(/** @type {{ at: number, pct: number }[]} */ ([]));
  useEffect(() => {
    if (pct == null) {
      samples.current = [];
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- a finished move has no time left to show */
      setEta("");
      return;
    }
    const now = Date.now();
    const last = samples.current[samples.current.length - 1];
    if (!last || last.pct !== pct) samples.current.push({ at: now, pct });
    if (samples.current.length > 8) samples.current.shift();
    const first = samples.current[0];
    const seconds = (now - first.at) / 1000;
    const moved = pct - first.pct;
    if (seconds >= 20 && moved > 0) {
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- derived from the poll, not render state */
      setEta(etaText((100 - pct) / (moved / seconds)));
    }
  }, [pct]);
  return eta;
}

/**
 * Neutral status for backups moving to a new phrase. Hidden when `moving` is null.
 * `resealing` covers the last step (Luna re-sealing backup keys), which has no
 * percent of its own; when both are known they share one line instead of two.
 * When Connect storage is full it adds what happened and what to do, inline (no toast).
 */
function pauseMessage(member) {
  return member
    ? "Connect storage is full, so the update is paused and nothing old was deleted. An Admin can free up space or add storage."
    : "Connect storage is full, so the update is paused and nothing old was deleted. Free up space or add storage on Luna Connect to continue.";
}

export function MovingNote({ moving, resealing = false, className = "", member = false, surface = "secondary" }) {
  const pct = moving ? movingPercent(moving) : null;
  const eta = useMoveEta(pct);
  if (!moving && !resealing) return null;
  // The bar is the inverse of the panel it sits on, like FileOpProgress.
  const track = surface === "primary" ? "bg-secondary/10" : "bg-primary/10";
  const fill = surface === "primary" ? "surface-secondary" : "surface-primary";
  const line = pct != null
    ? `Updating your offsite backups to the new phrase · ${pct}%`
    : "Updating your offsite backups to the new phrase…";
  return (
    <div className={`space-y-2 text-sm ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p>{line}</p>
        {eta ? <p className="text-xs">{eta}</p> : null}
      </div>
      {pct != null ? (
        // color-scan: ignore-next-line overlay tint over theme variables only
        <div className={`h-1.5 w-full overflow-hidden rounded-pill p-px ${track}`}>
          <div className={`h-full rounded-pill ${fill}`} style={{ width: `${pct}%` }} />
        </div>
      ) : (
        <LinearProgress active label="Updating offsite backups" />
      )}
      {pct != null && !eta && (
        <p className="text-xs">This runs in the background. You can close this page.</p>
      )}
      {moving?.paused_full && <p>{pauseMessage(member)}</p>}
    </div>
  );
}

/**
 * Settings card panel for backups moving to a new phrase. Home rows
 * keep the compact MovingNote; this hangs its own surface inside the card so
 * the progress, time left, and pause notice read as one section.
 */
function MovingPanel({ moving, resealing = false, member = false }) {
  const pct = moving ? movingPercent(moving) : null;
  const eta = useMoveEta(pct);
  if (!moving && !resealing) return null;
  return (
    <div
      data-slot="moving-panel"
      className="m-late surface-primary rounded-large-element p-4 space-y-3"
    >
      <div className="flex items-start gap-3">
        <Upload size={ICON_SIZE.xl} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="font-mono text-sm font-normal">Updating offsite backups</h3>
            {pct != null && (
              <span className="shrink-0 text-xs tabular-nums">{pct}%</span>
            )}
          </div>
          <p className="text-sm">
            Luna is updating them to use your new recovery phrase.
          </p>
        </div>
      </div>
      <LinearProgress
        surface="primary"
        value={pct}
        active={pct == null}
        label="Updating offsite backups"
      />
      {eta ? <p className="text-xs">{eta}</p> : null}
      {pct != null && !eta && (
        <p className="text-xs">This runs in the background. You can close this page.</p>
      )}
      {moving?.paused_full && (
        <Callout tone="warning" surface="primary">
          {pauseMessage(member)}
        </Callout>
      )}
    </div>
  );
}

function formatDate(unixSeconds, withYear = true) {
  if (!unixSeconds) return "";
  return new Date(unixSeconds * 1000).toLocaleDateString(undefined, {
    ...(withYear ? { year: "numeric" } : {}),
    month: "long",
    day: "numeric",
  });
}

/** Status pill. The tint carries the state; the text stays neutral. */
function StatusPill({ tone, children }) {
  return (
    <span
      className={`inline-block shrink-0 rounded-chip border-2 px-3 py-1 text-xs text-primary ${tone}`}
    >
      {children}
    </span>
  );
}

/**
 * Settings card for offsite recovery phrase.
 * `dialog` is one of: null | {kind: "check"} | {kind: "change"} | {kind: "lost"}.
 * "change" and "lost" open PhraseReplaceFlow. Closing a dialog unmounts it, which drops any
 * words and key material it held. The old phrase's key and the Luna password are kept in
 * `secrets` (a ref, never state, storage or the query cache) only while a replacement is open.
 */
export default function RecoveryPhraseCard() {
  const auth = useOptionalAuth();
  const userId = auth?.user?.id != null ? String(auth.user.id) : "";
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState(null);
  const { addToast } = useToast();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [replaceError, setReplaceError] = useState("");
  const [savedExposed, setSavedExposed] = useState(false);
  const [retireError, setRetireError] = useState("");
  const secrets = useRef({ oldEntropy: null, password: "" });
  // Bumped by every save and every close, so an answer that arrives after the dialog closed is ignored.
  const attemptRef = useRef(0);
  // Bumped when a password was refused: the flow goes back to its password step.
  const [passwordRetry, setPasswordRetry] = useState(0);

  const replace = useMutation({
    mutationFn: async (/** @type {any} */ vars) => {
      const { replacePhrase } = await loadPhrase();
      return replacePhrase({ proof: vars.proof, exposed: vars.exposed, newPhrase: vars.newPhrase, lunaId, userId, signingPublic });
    },
    onSuccess: (data, { kind, exposed, attempt }) => {
      const stale = attempt !== attemptRef.current;
      const failed = Number(data?.rescope_failed) || 0;
      addToast({
        type: "success",
        message: kind === "change" ? "Recovery phrase changed." : "New recovery phrase saved.",
        ...(failed > 0 && {
          description: `${failed} ${failed === 1 ? "private backup" : "private backups"} could not be kept. Luna removes ${failed === 1 ? "its" : "their"} older versions after 30 days.`,
        }),
      });
      queryClient.invalidateQueries({ queryKey: PHRASE_QUERY_KEY });
      if (stale) return;
      // Changing with "Someone may have it" ends with the optional delete step, so stay open.
      if (kind === "change" && exposed) {
        secrets.current = { oldEntropy: null, password: "" };
        setSavedExposed(true);
        return;
      }
      closeReplace();
    },
    // Refused or failed: the message stays inline in the open dialog, with no toast and no retry.
    onError: (err, { proof, attempt }) => {
      if (attempt !== attemptRef.current) return;
      const isPassword = "password" in proof;
      setReplaceError(replaceErrorMessage(err, isPassword ? "password" : "old"));
      if (!isPassword) return;
      const status = /** @type {{ status?: number } | undefined} */ (err)?.status;
      if (status === 403 || status === 429) {
        // Never send a refused password again: ask for it afresh, with a new phrase.
        setPasswordRetry((n) => n + 1);
      } else {
        secrets.current.password = proof.password;
      }
    },
  });

  const status = useQuery({
    queryKey: PHRASE_QUERY_KEY,
    queryFn: getPhraseStatus,
    // Poll only while Luna is re-sealing; stop as soon as status says it is done.
    refetchInterval: (query) => (query.state.data?.resealing ? RESEAL_POLL_MS : false),
  });

  const retireOlder = useMutation({
    mutationFn: () => deleteJson("/api/v1/private-backups/older-versions"),
    onSuccess: () => {
      addToast({
        type: "success",
        message: "Older private versions will be deleted.",
        description: "Luna deletes them from offsite storage at its next offsite backup, usually within 6 hours.",
      });
      queryClient.invalidateQueries({ queryKey: PHRASE_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ["offsite-backups"] });
      closeReplace();
    },
    // The open modal owns the error: no toast.
    onError: (err) => setRetireError(apiErrorMessage(err, "Could not delete the older private versions. Try again.")),
  });

  const deleteOldCopies = useMutation({
    mutationFn: () => deleteJson("/api/v1/private-backups/old-copies"),
    onSuccess: () => {
      setConfirmingDelete(false);
      setDeleteError("");
      addToast({
        type: "success",
        message: "Backups made with your old phrase will be deleted.",
        description: "Luna deletes them from offsite storage at its next offsite backup, usually within 6 hours.",
      });
      queryClient.invalidateQueries({ queryKey: PHRASE_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ["offsite-backups"] });
    },
    onError: (err) => setDeleteError(apiErrorMessage(err, "Could not delete those backups. Try again.")),
  });


  const close = () => {
    setDialog(null);
    queryClient.invalidateQueries({ queryKey: PHRASE_QUERY_KEY });
  };
  const lunaId = status.data?.luna_id ?? "";
  const signingPublic = status.data?.signing_public ?? "";
  const isSet = Boolean(status.data?.set);

  function closeReplace() {
    attemptRef.current += 1;
    secrets.current = { oldEntropy: null, password: "" };
    setReplaceError("");
    setSavedExposed(false);
    setRetireError("");
    setDialog(null);
  }

  /** Answer to "Check my phrase" in the change flow: refused phrases stop here; a good one is kept in memory for the save. */
  async function proveOldPhrase(phrase) {
    const { checkPhraseWords } = await loadPhrase();
    const entropy = await checkPhraseWords(phrase, lunaId);
    if (!entropy) return false;
    secrets.current.oldEntropy = entropy;
    return true;
  }

  /** Derive the phrase keys while the form is idle; imports the key code on first use. */
  function warmPhraseKeys(phrase) {
    loadPhrase()
      .then(({ prewarmPhraseKeys }) => prewarmPhraseKeys(phrase, lunaId))
      .catch(() => {});
  }

  /** The lost flow's password is only checked when the save goes through, so it is kept for that call. */
  function proveLost({ password }) {
    secrets.current.password = password;
    setReplaceError("");
    return true;
  }

  /** "Lost your phrase?" inside the change flow: start the lost flow from its first step. */
  function switchToLost() {
    attemptRef.current += 1;
    secrets.current = { oldEntropy: null, password: "" };
    setReplaceError("");
    setDialog({ kind: "lost" });
  }

  function saveReplace({ exposed, newPhrase }) {
    const kind = dialog?.kind;
    const oldEntropy = secrets.current.oldEntropy;
    if (kind === "change" && !oldEntropy) {
      setReplaceError("Enter your current phrase again, then try once more.");
      return;
    }
    const password = secrets.current.password;
    if (kind === "lost" && !password) {
      setReplaceError("Enter your Luna password again.");
      setPasswordRetry((n) => n + 1);
      return;
    }
    // The password is used once; a failure that isn't a refusal puts it back for a retry.
    if (kind === "lost") secrets.current.password = "";
    const proof = kind === "change" ? { oldEntropy } : { password };
    setReplaceError("");
    attemptRef.current += 1;
    replace.mutate({ kind, proof, exposed, newPhrase, attempt: attemptRef.current });
  }

  const isMember = auth?.user?.role !== undefined && auth.user.role !== "admin";
  const oldCopies = status.data?.old_phrase_copies;
  const removedOn = formatDate(oldCopies?.removed_at, false);
  const oldCopiesLine = removedOn
    ? `Backups made with your old phrase · removed on ${removedOn}`
    : "Backups made with your old phrase";
  const checkDue = Boolean(status.data?.check_due);

  let body;
  if (status.isPending) {
    body = <p className="m-late px-4 py-3 text-primary text-sm">Loading your recovery phrase details…</p>;
  } else if (status.isError) {
    body = <p className="m-late px-4 py-3 text-primary text-sm">Could not load your recovery phrase details. Try again later.</p>;
  } else if (!isSet) {
    // A phrase is only needed for offsite backups, so this is the ordinary state until someone
    // sets one up. Nothing blocks the app on it.
    body = (
      <div className="m-late px-5 py-4 space-y-3">
        <p className="text-primary text-sm">
          Offsite backups of your files can start once you set one up.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone="bg-warning/20 border-warning/30">Not set up</StatusPill>
          <Button variant="primary" size="sm" onClick={() => setDialog({ kind: "setup" })}>
            Set up
            <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        </div>
      </div>
    );
  } else {
    const setOn = formatDate(status.data?.set_at);
    const checkedAt = status.data?.last_checked_at;
    const checked = checkedAt ? `Last checked ${formatDate(checkedAt, false)}` : "Not checked yet";
    const phraseWords = status.data?.phrase_words;
    const setLine = [phraseWords ? `${phraseWords} words` : null, setOn ? `Set up on ${setOn}` : null, checked]
      .filter(Boolean)
      .join(" · ");
    body = (
      <>
        <div className="m-late px-5 py-4 space-y-3">
          <p className="text-primary text-sm">{setLine}</p>
          <div className="flex flex-wrap items-center gap-2">
            {checkDue ? (
              <StatusPill tone="bg-warning/20 border-warning/30">Check due</StatusPill>
            ) : (
              <StatusPill tone="bg-success/20 border-success/30">Ready</StatusPill>
            )}
            <Button variant={checkDue ? "primary" : "outline"} size="sm" onClick={() => setDialog({ kind: "check" })}>
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
              Check my phrase
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!userId || !lunaId}
              onClick={() => setDialog({ kind: "change" })}
            >
              <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
              Change phrase
            </Button>
          </div>
          <MovingPanel
            moving={status.data?.moving}
            resealing={Boolean(status.data?.resealing)}
            member={isMember}
          />
        </div>
        {oldCopies?.count > 0 && (
          <SettingsRow
            className="m-late"
            stack
            label="Old phrase backups"
            description={oldCopiesLine}
            keywords={["old phrase", "backups", "delete backups", "offsite", "recovery phrase"]}
          >
            <Button variant="outline" size="sm" onClick={() => setConfirmingDelete(true)}>
              <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
              Delete now
            </Button>
          </SettingsRow>
        )}
        <div className="px-4 py-3">
          <CollapsibleSection title="Lost your recovery phrase?" mono pill surface="secondary">
            <p className="mb-3 text-primary text-sm">
              Get a new phrase without the old one. The new phrase opens your shared offsite backups, but not private items backed up with the old phrase.
            </p>
            <Button variant="accent" size="sm" disabled={!userId || !lunaId} onClick={() => setDialog({ kind: "lost" })}>
              <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
              Get a new phrase
            </Button>
          </CollapsibleSection>
        </div>
      </>
    );
  }

  return (
    <>
      <SettingsCard
        icon={KeyRound}
        title="Recovery phrase"
        padding={false}
        noHeightAnim={false}
        keywords={["recovery", "phrase", "recovery words", "backup", "offsite", "key", "words", "24 words", "private backup"]}
        headerActions={
          <InfoHint
            label="What the recovery phrase is"
            content="The 24 words that open your offsite backups. Luna never sees them."
          />
        }
      >
        {body}
      </SettingsCard>

      <ConfirmModal
        open={confirmingDelete}
        variant="danger"
        title="Delete backups made with your old phrase?"
        confirmLabel="Delete now"
        loading={deleteOldCopies.isPending}
        onClose={() => {
          setConfirmingDelete(false);
          setDeleteError("");
        }}
        onConfirm={() => deleteOldCopies.mutate()}
      >
        <p className="text-primary text-sm">
          These backups can only be opened with your old phrase. Deleting them removes them from offsite storage for good. Backups made with your new phrase stay.
        </p>
        {deleteError && <p role="alert" className="mt-2 text-primary text-sm">{deleteError}</p>}
      </ConfirmModal>

      {dialog?.kind === "setup" && (
        <Suspense fallback={null}><PhraseSetupModal open onClose={close} /></Suspense>
      )}
      {dialog?.kind === "check" && (
        <Suspense fallback={null}>
          <RecoveryPhraseCheck
            verify={async (phrase) => {
              const { checkPhraseWords } = await loadPhrase();
              return Boolean(await checkPhraseWords(phrase, lunaId));
            }}
            onPhraseComplete={warmPhraseKeys}
            words={status.data?.phrase_words ?? 0}
            onVerified={() => {
              addToast(PHRASE_CHECKED_TOAST);
              close();
            }}
            onLost={() => setDialog({ kind: "lost" })}
            onClose={close}
          />
        </Suspense>
      )}
      {(dialog?.kind === "change" || dialog?.kind === "lost") && (
        <Suspense fallback={null}>
          <PhraseReplaceFlow
            key={dialog.kind}
            kind={dialog.kind}
            words={status.data?.phrase_words ?? 0}
            onLost={switchToLost}
            onClose={closeReplace}
            onProve={(proof) => ("phrase" in proof ? proveOldPhrase(proof.phrase) : proveLost(proof))}
            onPhraseTyped={warmPhraseKeys}
            onSave={saveReplace}
            busy={replace.isPending}
            error={replaceError}
            passwordRetry={passwordRetry}
            saved={savedExposed}
            onRetire={() => { setRetireError(""); retireOlder.mutate(); }}
            retiring={retireOlder.isPending}
            retireError={retireError}
          />
        </Suspense>
      )}
    </>
  );
}
