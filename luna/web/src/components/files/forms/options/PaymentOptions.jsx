import { useState } from "react";
import PropTypes from "prop-types";
import { TriangleAlert } from "lucide-react";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import FormInput from "../../../common/forms/FormInput.jsx";
import {
  convertMinor,
  isValidAmountMinor,
  majorTextToMinor,
  minAmountMinor,
  minorToMajorText,
} from "../../../../lib/formCurrency.js";

const CURRENCY_OPTIONS = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "CHF"].map((code) => ({
  value: code.toLowerCase(),
  label: code,
}));

const AMOUNT_MODES = [
  { value: "fixed", label: "Fixed amount" },
  { value: "formula", label: "From a calculated value" },
];

/**
 * Whether `text` can be (the start of) a Stripe publishable key. Only `pk_`
 * keys are allowed: the whole question list goes to every respondent, so a
 * secret or restricted key (`sk_`, `rk_`) must never be stored here. The server
 * applies the same rule (`publishable_key_ok` in stripe_key.rs) and drops
 * anything else before respondents see the form.
 * @param {string} text
 */
function looksPublishable(text) {
  if (text === "") return true;
  if ("pk_".startsWith(text)) return true;
  return /^pk_[A-Za-z0-9_]*$/.test(text);
}

const PUBLISHABLE_ONLY =
  "Only a publishable key goes here (it starts with pk_). Never paste a secret key.";

/** @param {{ label: string, htmlFor?: string, hint?: any, children?: any }} props */
function Row({ label, htmlFor, hint, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        <label htmlFor={htmlFor} className="text-sm text-primary">
          {label}
        </label>
        {hint}
      </div>
      {children}
    </div>
  );
}
Row.propTypes = {
  label: PropTypes.string.isRequired,
  htmlFor: PropTypes.string,
  hint: PropTypes.node,
  children: PropTypes.node,
};

/** @param {{ children: any }} props */
function WarningNotice({ children }) {
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-large-element border border-warning/30 bg-warning/20 px-3 py-2 text-sm text-primary"
    >
      <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}
WarningNotice.propTypes = { children: PropTypes.node.isRequired };

/**
 * Options for a Stripe payment question: amount (fixed or calculated),
 * currency and the publishable key. A fixed amount is stored as whole
 * smallest units in `config.amountMinor` (cents, yen), never a float; the
 * field shows and takes the ordinary amount for the chosen currency.
 * @param {{ question: any, canWrite?: boolean, onPatch: (patch: { config: object }) => void, keySaved?: boolean, isHttps?: boolean, formulaError?: string }} props
 */
export default function PaymentOptions({
  question,
  canWrite = false,
  onPatch,
  keySaved = false,
  isHttps = true,
  formulaError,
}) {
  const config = question?.config || {};
  const id = question?.id || "question";
  const mode = config.amountMode === "formula" ? "formula" : "fixed";
  const currency = typeof config.currency === "string" ? config.currency.toLowerCase() : "usd";
  const storedAmount = isValidAmountMinor(config.amountMinor) ? config.amountMinor : null;
  const storedText = minorToMajorText(storedAmount, currency);
  // What is typed stays as typed while it is incomplete ("12."); it falls back
  // to the stored amount whenever the stored amount changes from elsewhere.
  const [draft, setDraft] = useState(null);
  const [amountError, setAmountError] = useState("");
  const [keyRejected, setKeyRejected] = useState(false);
  const storedKey = typeof config.publishableKey === "string" ? config.publishableKey : "";
  const keyProblem = keyRejected || !looksPublishable(storedKey);
  const shownAmount = draft ?? storedText;
  const minAmount = minAmountMinor(currency);
  const belowMinimum = storedAmount !== null && minAmount !== null && storedAmount < minAmount;
  const amountProblem =
    amountError ||
    (config.amountMinor != null && storedAmount === null ? "Enter an amount above zero." : "") ||
    (belowMinimum ? `Stripe takes at least ${minorToMajorText(minAmount, currency)} ${currency.toUpperCase()}.` : "");

  return (
    <div className="space-y-3" data-slot="payment-options">
      {!isHttps ? <WarningNotice>Payments only work when this form is opened over https.</WarningNotice> : null}
      {!keySaved ? <WarningNotice>Save your Stripe key in the form settings first.</WarningNotice> : null}
      <Row label="Amount type">
        <SegmentedControl
          surface="primary"
          aria-label="Amount type"
          options={AMOUNT_MODES}
          value={mode}
          onChange={(v) => {
            if (!canWrite) return;
            onPatch({ config: { amountMode: v } });
          }}
        />
      </Row>
      {mode === "fixed" ? (
        <div className="space-y-1">
        <Row label="Amount" htmlFor={`${id}-amount`}>
          <FormInput
            name={`${id}-amount`}
            type="text"
            inputMode="decimal"
            surface="primary"
            value={shownAmount}
            onChange={(e) => {
              const raw = e.target.value;
              setDraft(raw);
              const parsed = majorTextToMinor(raw, currency);
              if ("error" in parsed) {
                setAmountError(parsed.error);
                return;
              }
              setAmountError("");
              onPatch({ config: { amountMinor: parsed.minor } });
            }}
            onBlur={() => {
              setDraft(null);
              setAmountError("");
            }}
            disabled={!canWrite}
            aria-invalid={amountProblem ? true : undefined}
            className="mb-0 w-36"
          />
        </Row>
        {amountProblem ? <InlineError surface="primary">{amountProblem}</InlineError> : null}
        </div>
      ) : (
        <div className="space-y-1">
          <Row
            label="Formula"
            htmlFor={`${id}-formula`}
            hint={
              <InfoHint
                surface="primary"
                content={
                  <>
                    Refer to another question with <InlinePill>{"{question id}"}</InlinePill>, then add, subtract,
                    multiply or use functions like <InlinePill>round()</InlinePill>.
                  </>
                }
              />
            }
          >
            <FormInput
              name={`${id}-formula`}
              surface="primary"
              value={typeof config.amountFormula === "string" ? config.amountFormula : ""}
              onChange={(e) => onPatch({ config: { amountFormula: e.target.value } })}
              disabled={!canWrite}
              aria-invalid={formulaError ? true : undefined}
              className="mb-0 w-64"
            />
          </Row>
          {formulaError ? <InlineError surface="primary">{formulaError}</InlineError> : null}
        </div>
      )}
      <Row label="Currency">
        <Dropdown
          options={CURRENCY_OPTIONS}
          value={currency}
          disabled={!canWrite}
          bg="primary"
          aria-label="Currency"
          onChange={(value) => {
            setDraft(null);
            setAmountError("");
            // The same typed amount in the new currency's units; one that
            // cannot be kept exactly (12.50 yen) is cleared, not rounded.
            /** @type {Record<string, unknown>} */
            const next = { currency: value };
            if (storedAmount !== null) next.amountMinor = convertMinor(storedAmount, currency, value);
            onPatch({ config: next });
          }}
        />
      </Row>
      <Row
        label="Publishable key"
        htmlFor={`${id}-publishable-key`}
        hint={
          <InfoHint
            surface="primary"
            content={
              <>
                Stripe's public key. It starts with <InlinePill>pk_</InlinePill> and is safe to put in the form.
              </>
            }
          />
        }
      >
        <div className="flex flex-col items-end gap-1">
          <FormInput
            name={`${id}-publishable-key`}
            surface="primary"
            value={storedKey}
            onChange={(e) => {
              const next = e.target.value.trim();
              if (!looksPublishable(next)) {
                setKeyRejected(true);
                return;
              }
              setKeyRejected(false);
              onPatch({ config: { publishableKey: next } });
            }}
            disabled={!canWrite}
            className="mb-0 w-64"
          />
          {keyProblem ? <InlineError surface="primary">{PUBLISHABLE_ONLY}</InlineError> : null}
        </div>
      </Row>
    </div>
  );
}

PaymentOptions.propTypes = {
  question: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
  keySaved: PropTypes.bool,
  isHttps: PropTypes.bool,
  formulaError: PropTypes.string,
};
