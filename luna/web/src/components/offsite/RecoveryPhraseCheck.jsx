import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import { phraseToEntropy } from "@libreloom/ui/lib/offsite/backupCrypto.js";
import { shakeElement } from "@libreloom/ui/utils/shake.js";
import { blankWords, dropPhraseKeys, WORD_SET } from "../../lib/offsitePhrase";
import PhraseWordsInput from "./PhraseWordsInput.jsx";
import { Check, CircleHelp } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const REFUSED = "That isn't the recovery phrase for your account. Check each word against what you wrote down.";

/**
 * Asks for the recovery phrase, every word in order, and hands it to `verify`.
 * Props only: the caller decides how the phrase is proven (`verify` resolves true or false).
 * Success is always `onVerified(phrase)`; the caller closes the dialog (and toasts, when it is a check).
 * The phrase always has 24 words. `words` is accepted for older callers and ignored.
 * The phrase lives only in this component's state and is wiped when it closes or succeeds.
 */
export default function RecoveryPhraseCheck({
  open = true,
  onClose,
  onVerified = null,
  verify,
  // eslint-disable-next-line no-unused-vars -- kept so older callers can still pass it
  mode = "check",
  error: externalError = "",
  title = "Check my phrase",
  submitLabel = "Check",
  // eslint-disable-next-line no-unused-vars -- older callers still pass it
  words: _knownCount = 0,
  onLost = null,
  // Called (debounced) once every word is filled and valid, so the caller can
  // derive the phrase's keys while the form is idle instead of inside the
  // click. Purely an optimisation; the check works without it.
  onPhraseComplete = null,
}) {
  const count = 24;
  const [typed, setTyped] = useState(blankWords);
  const [error, setError] = useState("");
  const [refused, setRefused] = useState(false);
  const [strict, setStrict] = useState(false);
  const [checking, setChecking] = useState(false);
  const inputRef = useRef(null);
  const formRef = useRef(null);

  // Wipe the phrase whenever the dialog closes or goes away.
  useEffect(() => {
    if (open) return;
    /* eslint-disable react-hooks/set-state-in-effect -- clear secret state on close */
    setTyped(blankWords());
    setError("");
    setRefused(false);
    setStrict(false);
    /* eslint-enable react-hooks/set-state-in-effect */
    dropPhraseKeys();
  }, [open]);

  const shown = typed.slice(0, count);
  const filled = shown.filter((w) => WORD_SET.has(w)).length;
  const completePhrase = filled === count ? shown.join(" ") : "";

  // A dialog that goes away without closing (a route change) must not leave a
  // derived key set behind.
  useEffect(() => () => dropPhraseKeys(), []);

  // Derive the keys as soon as the last word lands, not when Check is pressed.
  // A zero-delay task lets the input's own render finish first; the derivation
  // then runs while the form is idle, and the click that follows is quick.
  useEffect(() => {
    if (!completePhrase || !onPhraseComplete) return undefined;
    const timer = setTimeout(() => onPhraseComplete(completePhrase), 0);
    return () => clearTimeout(timer);
  }, [completePhrase, onPhraseComplete]);
  const message = error || externalError;

  function change(next) {
    setTyped(next);
    setError("");
    setStrict(false);
  }

  function fail(text) {
    setError(text);
    shakeElement(formRef.current);
  }

  async function submit(event) {
    event.preventDefault();
    if (checking) return;
    setError("");
    const empty = shown.findIndex((w) => !w);
    if (empty !== -1) {
      fail(`Fill in word ${empty + 1}.`);
      inputRef.current?.focusBox(empty);
      return;
    }
    const off = shown.map((w, i) => (WORD_SET.has(w) ? 0 : i + 1)).filter(Boolean);
    if (off.length > 0) {
      setStrict(true);
      shakeElement(formRef.current);
      inputRef.current?.focusBox(off[0] - 1);
      return;
    }
    const phrase = shown.join(" ");
    try {
      phraseToEntropy(phrase);
    } catch {
      fail(`These ${count} words don't form a recovery phrase. A word may be wrong or out of order.`);
      return;
    }
    setChecking(true);
    try {
      const ok = await verify(phrase);
      if (!ok) {
        setRefused(true);
        fail(REFUSED);
        return;
      }
      setTyped(blankWords());
      setRefused(false);
      onVerified?.(phrase);
    } catch (err) {
      setError(err?.message || "Could not check your phrase. Try again.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <ModalCard open={open} title={title} onClose={onClose} size="md" initialFocusRef={inputRef}>
      <form ref={formRef} onSubmit={submit} noValidate className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <p className="text-primary text-sm">
            {`Type your ${count} words in order, from where you wrote them down.`}
          </p>
          <span className="shrink-0 text-xs font-mono">{`${filled} of ${count}`}</span>
        </div>
        <PhraseWordsInput
          ref={inputRef}
          words={typed}
          onChange={change}
          lengthKnown
          strict={strict}
        />
        {message && <InlineError>{message}</InlineError>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {refused && onLost && (
            <Button type="button" variant="ghost" surface="secondary" size="sm" onClick={onLost}>
              <CircleHelp size={ICON_SIZE.sm} aria-hidden="true" />
              Lost your phrase?
            </Button>
          )}
          <Button type="submit" variant="primary" size="sm" loading={checking} disabled={checking}>
            <Check size={ICON_SIZE.sm} aria-hidden="true" />
            {submitLabel}
          </Button>
        </div>
      </form>
    </ModalCard>
  );
}

RecoveryPhraseCheck.propTypes = {
  onPhraseComplete: PropTypes.func,
  open: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  onVerified: PropTypes.func,
  verify: PropTypes.func.isRequired,
  mode: PropTypes.oneOf(["check", "step"]),
  error: PropTypes.string,
  title: PropTypes.string,
  submitLabel: PropTypes.string,
  onLost: PropTypes.func,
};
