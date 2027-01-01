import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ArrowRight, ChevronRight, Clock, Globe, History, KeyRound, Link2, RefreshCw, Shield, TriangleAlert } from "lucide-react";
import { cn } from "@libreloom/ui/lib/utils.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { entropyToPhrase } from "@libreloom/ui/lib/offsite/backupCrypto.js";
import { shakeElement } from "@libreloom/ui/utils/shake.js";
import RecoveryPhraseCheck from "./RecoveryPhraseCheck.jsx";
import PhraseWriteDown from "./PhraseWriteDown.jsx";

const NO_HEADINGS = { show: "", confirm: "" };

/** Private-history facts for the lost flow (plan 4.3): without the old phrase, Luna can't keep them. */
const LOST_PRIVATE_FACTS = {
  safe: { icon: Clock, text: "Older private items kept 30 days, then removed." },
  exposed: { icon: Clock, text: "Older private items removed at the next offsite backup." },
};

const MAY_HAVE_IT_FACTS = [
  { icon: KeyRound, text: "New files stop opening with the old phrase." },
  { icon: RefreshCw, text: "Backups move to the new phrase over the next few days." },
  { icon: History, text: "Unchanged files still open with the old phrase." },
  { icon: Link2, text: "Connect also needs your sign-in or a share link." },
];

const ONLY_MINE_FACTS = [
  { icon: KeyRound, text: "Your new phrase takes over." },
  { icon: Globe, text: "Nothing uploads again." },
];

/**
 * One answer to "Could someone else have your phrase?": a card you pick, with
 * its consequences as short icon-led facts. The consequences belong to the
 * choice, so they cannot be read apart from it.
 */
function Answer({ icon: Icon, label, facts, onPick, caution = false }) {
  return (
    <button
      type="button"
      onClick={() => {
        haptic("medium");
        onPick();
      }}
      className={cn(
        "flex h-full w-full flex-col rounded-large-element border-2 p-4 text-left m-state",
        caution ? "border-accent/40 hover:border-accent" : "border-transparent",
        "surface-primary hover:ring-2 hover:ring-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
      )}
    >
      <span className="flex items-center gap-3">
        <span
          className={cn(
            "grid size-9 shrink-0 place-items-center rounded-pill",
            caution ? "bg-warning/20" : "surface-secondary",
          )}
        >
          <Icon size={ICON_SIZE.md} aria-hidden="true" />
        </span>
        <span className="flex-1 font-mono text-sm">{label}</span>
        <ChevronRight size={ICON_SIZE.md} aria-hidden="true" className="shrink-0" />
      </span>
      <span className="mt-3 flex flex-col gap-2 border-t border-accent/20 pt-3 text-sm">
        {facts.map(({ icon: FactIcon, text }) => (
          <span key={text} className="flex items-start gap-2">
            <FactIcon size={ICON_SIZE.sm} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span>{text}</span>
          </span>
        ))}
      </span>
    </button>
  );
}

Answer.propTypes = {
  icon: PropTypes.elementType.isRequired,
  label: PropTypes.string.isRequired,
  facts: PropTypes.arrayOf(
    PropTypes.shape({
      icon: PropTypes.elementType.isRequired,
      text: PropTypes.string.isRequired,
    }),
  ).isRequired,
  onPick: PropTypes.func.isRequired,
  caution: PropTypes.bool,
};

/**
 * Replaces a recovery phrase. Props only: the caller proves, signs and saves.
 * change: check the old phrase, ask the question, show and confirm the new phrase (PhraseWriteDown), save.
 * lost: say what is lost, ask the question, ask for the Luna password, new phrase, save.
 * `onProve(proof)` gets `{ phrase }` (change) or `{ password }` (lost) and may resolve false
 * to refuse it; `error` is the caller's inline message (wrong password, locked out, save failed).
 * `words` is the length of the phrase being replaced (24 or 0 when unknown); `onLost` is the check's
 * "Lost your phrase?" button. The new phrase and the password live only in this component's state.
 * After a saved change with "Someone may have it" the caller sets `saved`, and the flow ends with
 * the optional "Delete older private versions" step: `onRetire()` deletes, `onClose` skips.
 * `retireError` is that step's inline message; the caller owns the call and the success toast.
 */
export default function PhraseReplaceFlow({
  kind,
  open = true,
  onClose,
  onProve,
  onSave,
  busy = false,
  error = "",
  saved = false,
  onRetire = () => {},
  retiring = false,
  retireError = "",
  passwordRetry = 0,
  words: oldLength = 0,
  onLost = null,
  // Called (debounced) when the old phrase is fully typed, so the caller can
  // derive its keys while the form is idle. Optimisation only.
  onPhraseTyped = null,
}) {
  const lost = kind === "lost";
  const [step, setStep] = useState(lost ? "warn" : "check");
  const [exposed, setExposed] = useState(false);
  const [password, setPassword] = useState("");
  const [proving, setProving] = useState(false);
  const [localError, setLocalError] = useState("");
  const [writeStep, setWriteStep] = useState("show");
  const formRef = useRef(null);
  const savingRef = useRef(false);

  // Wipe everything secret when the dialog closes.
  useEffect(() => {
    if (open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- clear secret state on close */
    setStep(lost ? "warn" : "check");
    setPassword("");
    setWriteStep("show");
    setExposed(false);
    setLocalError("");
    savingRef.current = false;
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [open, lost]);

  // The caller refused the password: drop the new phrase and ask for the password again.
  const seenRetry = useRef(passwordRetry);
  useEffect(() => {
    if (passwordRetry === seenRetry.current) return;
    seenRetry.current = passwordRetry;
    setPassword("");
    setLocalError("");
    setStep("password");
  }, [passwordRetry]);

  // A save is in flight until the caller finishes (busy ends) or answers (an error, or a refused password).
  useEffect(() => {
    if (!busy) savingRef.current = false;
  }, [busy, error, passwordRetry]);

  const privateFact = lost ? LOST_PRIVATE_FACTS : null;
  const shownError = localError || error;

  function fail(message) {
    setLocalError(message);
    shakeElement(formRef.current);
  }

  function startNewPhrase() {
    setLocalError("");
    setWriteStep("show");
    setStep("write");
  }

  function answer(isExposed) {
    setExposed(isExposed);
    setLocalError("");
    if (lost) setStep("password");
    else startNewPhrase();
  }

  async function submitPassword(event) {
    event.preventDefault();
    if (proving || busy || !password) return;
    const typed = password;
    setPassword("");
    setLocalError("");
    setProving(true);
    try {
      const ok = await onProve({ password: typed });
      if (ok === false) {
        fail(error ? "" : "That is not your Luna password. Try again.");
        return;
      }
      startNewPhrase();
    } catch (err) {
      setLocalError(err?.message || "Could not check your password. Try again.");
    } finally {
      setProving(false);
    }
  }

  async function verifyOldPhrase(phrase) {
    const ok = await onProve({ phrase });
    return ok !== false;
  }

  /** The new phrase is written down and confirmed: hand it to the caller to save. */
  function save(entropy) {
    if (busy || savingRef.current) return;
    setLocalError("");
    savingRef.current = true;
    onSave({ exposed, newPhrase: entropyToPhrase(entropy) });
  }

  if (saved) {
    return (
      <ConfirmModal
        open={open}
        onClose={onClose}
        onConfirm={() => onRetire()}
        variant="warning"
        title="Delete older private versions?"
        confirmLabel="Delete older versions"
        loading={retiring}
        error={retireError || null}
      >
        <div className="space-y-2">
          <p className="text-primary text-sm">
            This deletes earlier versions of your private items, and files you deleted that exist only offsite. They can't be brought back.
          </p>
          <p className="text-primary text-sm">
            If you cancel, Luna keeps them, and your old phrase may still open them.
          </p>
        </div>
      </ConfirmModal>
    );
  }

  if (step === "warn") {
    return (
      <ConfirmModal
        open={open}
        onClose={onClose}
        onConfirm={() => setStep("question")}
        variant="warning"
        title="Get a new phrase?"
        confirmLabel="Continue"
      >
        <div className="space-y-2">
          <p className="text-primary text-sm">Your new phrase can't open private items backed up with your old phrase.</p>
          <p className="text-primary text-sm">Your shared offsite backups stay open to you with the new phrase.</p>
        </div>
      </ConfirmModal>
    );
  }

  if (step === "check") {
    return (
      <RecoveryPhraseCheck
        open={open}
        mode="step"
        title="Enter your current phrase"
        submitLabel="Continue"
        words={oldLength}
        onLost={onLost}
        error={error}
        verify={verifyOldPhrase}
        onPhraseComplete={onPhraseTyped}
        onVerified={() => setStep("question")}
        onClose={onClose}
      />
    );
  }

  if (step === "question") {
    const exposedFacts = lost
      ? [...MAY_HAVE_IT_FACTS.slice(0, 3), privateFact.exposed, ...MAY_HAVE_IT_FACTS.slice(3)]
      : MAY_HAVE_IT_FACTS;
    return (
      <ModalCard open={open} title="Could someone else have your phrase?" onClose={onClose} size="lg">
        <div className="grid gap-3 sm:grid-cols-2">
          <Answer
            icon={Shield}
            label={lost ? "No, it's just lost" : "No, it's only mine"}
            facts={lost
              ? [{ icon: Globe, text: "Shared backups stay open." }, privateFact.safe]
              : ONLY_MINE_FACTS}
            onPick={() => answer(false)}
          />
          <Answer
            icon={TriangleAlert}
            label="Someone may have it"
            facts={exposedFacts}
            onPick={() => answer(true)}
            caution
          />
        </div>
      </ModalCard>
    );
  }

  if (step === "password") {
    return (
      <ModalCard open={open} title="Confirm it's you" onClose={onClose} size="md">
        <form ref={formRef} onSubmit={submitPassword} className="space-y-4">
          <FieldLabel htmlFor="phrase-current-password" surface="secondary">
            Your Luna password
          </FieldLabel>
          <input
            id="phrase-current-password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="off"
            className="w-full rounded-pill surface-primary border border-transparent px-5 py-2 text-sm outline-none focus:border-accent m-state"
          />
          {shownError && <InlineError>{shownError}</InlineError>}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" size="sm" loading={proving} disabled={proving || busy || !password}>
              Continue
              <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </div>
        </form>
      </ModalCard>
    );
  }

  return (
    <ModalCard
      open={open}
      title={writeStep === "confirm" ? "Confirm your new phrase" : "Your new recovery phrase"}
      onClose={onClose}
      size="md"
    >
      <PhraseWriteDown
        surface="secondary"
        saveLabel="Save recovery phrase"
        titles={NO_HEADINGS}
        intro={null}
        busy={busy}
        error={shownError}
        onStepChange={setWriteStep}
        onSave={save}
      />
    </ModalCard>
  );
}

PhraseReplaceFlow.propTypes = {
  onPhraseTyped: PropTypes.func,
  kind: PropTypes.oneOf(["change", "lost"]).isRequired,
  open: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  onProve: PropTypes.func.isRequired,
  onSave: PropTypes.func.isRequired,
  busy: PropTypes.bool,
  error: PropTypes.string,
  saved: PropTypes.bool,
  onRetire: PropTypes.func,
  retiring: PropTypes.bool,
  retireError: PropTypes.string,
  passwordRetry: PropTypes.number,
  words: PropTypes.number,
  onLost: PropTypes.func,
};
