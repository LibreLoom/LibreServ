import { useState } from "react";
import PropTypes from "prop-types";
import { CreditCard, ExternalLink, Save, Trash2 } from "lucide-react";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export const STRIPE_KEY_GUIDE_URL = "https://docs.stripe.com/keys/restricted-api-keys";

// Fixed text: no user or form data ever goes into this prompt.
export const FIXED_PROMPT =
  "How do I create a restricted Stripe API key that can only create and read PaymentIntents? Give me the exact steps in the Stripe dashboard.";

export const ASK_CHATGPT_URL = `https://chatgpt.com/?prompt=${encodeURIComponent(FIXED_PROMPT)}`;

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

// Only a restricted key (rk_) belongs here. A full secret key (sk_) can do far
// more than take a payment, so Luna refuses it before it leaves the browser.
const RESTRICTED_KEY = /^rk_(test|live)_\S+$/;
const NOT_RESTRICTED =
  "That is not a restricted key. In Stripe, create a restricted key that can only create and read PaymentIntents.";

function statusLabel(status) {
  if (!status?.saved) return "Not saved";
  return status.mode === "live" ? "Saved, live mode" : "Saved, test mode";
}

/**
 * Settings card for a form's Stripe key. The key is write-only: it is never
 * rendered. The input is cleared once the save succeeds; when the save fails
 * the pasted key stays so it can be sent again. `onSave` may return `false`
 * (or throw) to say it failed. Hiding the form for readers is only a
 * convenience: lunad must refuse the save without Write access.
 * @param {{ status: { saved: boolean, mode: 'test'|'live'|null }, canWrite: boolean, saving?: boolean, error?: string, late?: boolean, onSave: (key: string) => any, onRemove: () => any }} props
 */
export default function PaymentKeyCard({ status, canWrite, saving = false, error = "", late = false, onSave, onRemove }) {
  const [key, setKey] = useState("");
  const [keyError, setKeyError] = useState("");
  const saved = Boolean(status?.saved);
  const trimmed = key.trim();

  async function save() {
    if (!trimmed || saving) return;
    if (!RESTRICTED_KEY.test(trimmed)) {
      setKeyError(NOT_RESTRICTED);
      return;
    }
    setKeyError("");
    try {
      const result = await onSave(trimmed);
      if (result !== false) setKey("");
    } catch {
      // The parent shows the failure; the pasted key stays for another try.
    }
  }

  return (
    <SettingsCard icon={CreditCard} title="Stripe payments" late={late}>
      <SettingsRow label="Stripe key" stack>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Pill variant={saved ? "success" : "muted"}>{statusLabel(status)}</Pill>
          </div>
          {canWrite && (
            <form
              className="flex flex-col gap-2 lg:flex-row lg:items-center"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
            >
              <input
                type="password"
                autoComplete="off"
                aria-label="Stripe key"
                className={inputClass}
                value={key}
                disabled={saving}
                onChange={(e) => {
                  setKey(e.target.value);
                  setKeyError("");
                }}
                placeholder={saved ? "Paste a new key" : "Paste your Stripe key"}
              />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" loading={saving} disabled={!trimmed}>
                  <Save size={ICON_SIZE.sm} aria-hidden="true" />
                  {saved ? "Replace" : "Save key"}
                </Button>
                {saved && (
                  <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => onRemove()}>
                    <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                    Remove
                  </Button>
                )}
              </div>
            </form>
          )}
          {(keyError || error) && (
            <div>
              <Pill variant="error">{keyError || error}</Pill>
            </div>
          )}
        </div>
      </SettingsRow>
      <SettingsRow
        label="Setup help"
        description="Luna keeps the key on this Luna and never shows it again."
        stack
        hideDivider
      >
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm" variant="outline" surface="secondary">
            <a href={STRIPE_KEY_GUIDE_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
              Stripe key guide
            </a>
          </Button>
          <Button asChild size="sm" variant="outline" surface="secondary">
            <a href={ASK_CHATGPT_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={ICON_SIZE.sm} aria-hidden="true" />
              Ask ChatGPT
            </a>
          </Button>
        </div>
      </SettingsRow>
    </SettingsCard>
  );
}

PaymentKeyCard.propTypes = {
  status: PropTypes.shape({ saved: PropTypes.bool, mode: PropTypes.oneOf(["test", "live", null]) }).isRequired,
  canWrite: PropTypes.bool,
  saving: PropTypes.bool,
  error: PropTypes.string,
  onSave: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
};
