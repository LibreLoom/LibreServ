import { useState } from "react";
import PropTypes from "prop-types";
import { SlidersHorizontal } from "lucide-react";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { AUTO_DELETE_MAX_DAYS, cleanRedirectUrl } from "../../../lib/formDocument.js";

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

const REDIRECT_ERROR = "Use a web address that starts with https:// or http://.";
const PREFILL_HINT = "Add ?question-id=answer to the link. Each question shows its id behind its info icon.";
const AUTO_DELETE_HINT =
  "Answers older than this are removed by Luna within about half an hour of your last edit to this form. Pictures and files go with them, but answers with a payment are kept.";
const AUTO_SAVE_HINT = "Stays in the respondent's browser. Nothing is sent to Luna.";

/** A label with an info icon beside it. */
function Labeled({ text, hint }) {
  return (
    <span className="inline-flex items-center gap-2">
      {text}
      {hint ? <InfoHint content={hint} /> : null}
    </span>
  );
}

Labeled.propTypes = { text: PropTypes.string.isRequired, hint: PropTypes.string };

/**
 * A switch for a settings row. The row already shows the name, so the
 * Toggle's own label stays for screen readers only.
 */
function RowToggle({ label, checked, disabled, onChange }) {
  return (
    <Toggle
      className="[&>div:first-child]:sr-only"
      label={label}
      checked={checked}
      disabled={disabled}
      onChange={onChange}
    />
  );
}

RowToggle.propTypes = {
  label: PropTypes.string.isRequired,
  checked: PropTypes.bool.isRequired,
  disabled: PropTypes.bool,
  onChange: PropTypes.func.isRequired,
};

/**
 * How the form behaves for the people filling it in: button wording,
 * where they go afterwards, and what happens to their answers.
 *
 * @param {{ settings: Record<string, any>, canWrite: boolean, onSetting: (key: string, value: any) => void }} props
 */
export default function FormBehaviorSettings({ settings, canWrite, onSetting }) {
  const [redirectDraft, setRedirectDraft] = useState(settings.redirectUrl || "");
  const [redirectInvalid, setRedirectInvalid] = useState(false);
  const [daysDraft, setDaysDraft] = useState(String(settings.autoDeleteDays || 0));
  /** The number of days waiting for a yes in the confirm dialog, or null. */
  const [pendingDays, setPendingDays] = useState(/** @type {number | null} */ (null));

  function changeRedirect(value) {
    setRedirectDraft(value);
    const text = value.trim();
    if (!text) {
      setRedirectInvalid(false);
      onSetting("redirectUrl", "");
      return;
    }
    if (cleanRedirectUrl(text)) {
      setRedirectInvalid(false);
      onSetting("redirectUrl", text);
    } else {
      setRedirectInvalid(true);
    }
  }

  /** Typing only edits the draft. A half-typed number must never become the saved setting, because old answers are deleted by it. */
  function changeDays(value) {
    const digits = value.replace(/\D/g, "");
    const days = Math.min(Number(digits || 0), AUTO_DELETE_MAX_DAYS);
    setDaysDraft(digits === "" ? "" : String(days));
  }

  /**
   * Leaving the field or pressing Enter settles the number. Turning deletion
   * on, or making it stricter, waits for a yes because it cannot be undone.
   */
  function commitDays() {
    if (pendingDays !== null) return;
    const days = Math.min(Number(daysDraft || 0), AUTO_DELETE_MAX_DAYS);
    setDaysDraft(String(days));
    const saved = Number(settings.autoDeleteDays) || 0;
    if (days === saved) return;
    if (days > 0 && (saved === 0 || days < saved)) setPendingDays(days);
    else onSetting("autoDeleteDays", days);
  }

  function confirmDays() {
    if (pendingDays !== null) onSetting("autoDeleteDays", pendingDays);
    setPendingDays(null);
  }

  function cancelDays() {
    setPendingDays(null);
    setDaysDraft(String(settings.autoDeleteDays || 0));
  }

  const text = (key, label, placeholder) => (
    <SettingsRow label={label} stack>
      <input
        type="text"
        aria-label={label}
        className={inputClass}
        value={settings[key] || ""}
        disabled={!canWrite}
        placeholder={placeholder}
        onChange={(e) => onSetting(key, e.target.value)}
      />
    </SettingsRow>
  );

  return (
    <SettingsCard icon={SlidersHorizontal} title="Form behavior">
      {text("submitText", "Submit button text", "Submit")}
      <SettingsRow label="Go to a web address after sending" stack>
        <div className="flex flex-col gap-2">
          <input
            type="url"
            aria-label="Go to a web address after sending"
            aria-invalid={redirectInvalid}
            className={inputClass}
            value={redirectDraft}
            disabled={!canWrite}
            placeholder="https://example.com/thanks"
            onChange={(e) => changeRedirect(e.target.value)}
          />
          {redirectInvalid && (
            <div>
              <Pill variant="error">{REDIRECT_ERROR}</Pill>
            </div>
          )}
        </div>
      </SettingsRow>
      <SettingsRow label="Allow another response">
        <RowToggle
          label="Allow another response"
          checked={settings.allowRefill === true}
          disabled={!canWrite}
          onChange={(next) => onSetting("allowRefill", next)}
        />
      </SettingsRow>
      {settings.allowRefill === true && text("refillText", "Button text", "Send another response")}
      <SettingsRow label={<Labeled text="Fill answers from the link" hint={PREFILL_HINT} />}>
        <RowToggle
          label="Fill answers from the link"
          checked={settings.prefillFromUrl === true}
          disabled={!canWrite}
          onChange={(next) => onSetting("prefillFromUrl", next)}
        />
      </SettingsRow>
      <SettingsRow
        label={<Labeled text="Delete answers after" hint={AUTO_DELETE_HINT} />}
        description="Number of days. 0 keeps them."
        stack
      >
        <input
          type="text"
          inputMode="numeric"
          aria-label="Delete answers after"
          className={inputClass}
          value={daysDraft}
          disabled={!canWrite}
          onChange={(e) => changeDays(e.target.value)}
          onBlur={commitDays}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitDays();
          }}
        />
      </SettingsRow>
      {text("closedMessage", "Closed message", "This form is closed.")}
      {text("fullMessage", "Full message", "This form is full.")}
      <SettingsRow label={<Labeled text="Save unfinished answers on this device" hint={AUTO_SAVE_HINT} />} hideDivider>
        <RowToggle
          label="Save unfinished answers on this device"
          checked={settings.autoSave !== false}
          disabled={!canWrite}
          onChange={(next) => onSetting("autoSave", next)}
        />
      </SettingsRow>
      <ConfirmModal
        overlayClassName={NESTED_OVERLAY_CLASS}
        open={pendingDays !== null}
        onClose={cancelDays}
        onConfirm={confirmDays}
        title="Delete old answers automatically?"
        message={`Answers older than ${pendingDays} days are deleted for good, with their pictures and files. Answers with a payment are kept.`}
        variant="danger"
        confirmLabel="Turn on"
      />
    </SettingsCard>
  );
}

FormBehaviorSettings.propTypes = {
  settings: PropTypes.object.isRequired,
  canWrite: PropTypes.bool,
  onSetting: PropTypes.func.isRequired,
};
