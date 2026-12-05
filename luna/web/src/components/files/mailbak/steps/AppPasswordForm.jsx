// The app-password body of the sign-in step: a link to the provider's own
// help page, the password field, and a warning when the provider may stop
// allowing app passwords. The step around it draws the card.
import PropTypes from "prop-types";
import { Link } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { TermHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const INPUT_CLASS =
  "w-full rounded-pill border border-transparent surface-primary px-4 py-2 outline-none focus:border-accent";

/**
 * The provider's help page, or the ChatGPT fallback for a provider Luna does
 * not know. Renders nothing when the provider needs no link (Outlook).
 *
 * @param {{
 *   help?: { kind?: string | null, url?: string } | null,
 *   providerName?: string,
 *   surface?: "primary" | "secondary",
 * }} props
 */
export function HelpLink({ help, providerName = "your mail provider", surface = "secondary" }) {
  if (!help?.kind || !help?.url) return null;
  const label =
    help.kind === "vendor" ? `How to get one from ${providerName}` : "Ask ChatGPT how to get one";
  return (
    <Button asChild variant="outline" size="sm" surface={surface}>
      <a href={help.url} target="_blank" rel="noopener noreferrer">
        <Link size={ICON_SIZE.sm} aria-hidden="true" />
        {label}
      </a>
    </Button>
  );
}

HelpLink.propTypes = {
  help: PropTypes.shape({ kind: PropTypes.string, url: PropTypes.string }),
  providerName: PropTypes.string,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};

/**
 * @param {{
 *   value: { password?: string, provider_name?: string, help?: any, warning?: string | null, check?: any },
 *   onChange: (patch: any) => void,
 * }} props
 */
export default function AppPasswordForm({ value, onChange }) {
  const check = value.check || {};
  const providerName = value.provider_name || check.provider_name || "Your mail provider";
  const help = value.help || check.help || null;
  const warning = value.warning ?? check.warning ?? null;
  const password = value.password || "";

  return (
    <div className="space-y-3">
      <p className="text-sm">
        {providerName} needs an{" "}
        <TermHint content="A password just for apps, separate from your usual one.">
          app password
        </TermHint>
        , not your usual password.
      </p>

      <HelpLink help={help} providerName={providerName} />

      <div>
        <FieldLabel htmlFor="mailbak-app-password" surface="secondary">
          App password
        </FieldLabel>
        <input
          id="mailbak-app-password"
          type="password"
          autoComplete="off"
          className={INPUT_CLASS}
          value={password}
          onChange={(event) => onChange({ password: event.target.value })}
        />
      </div>

      <Card surface="primary" padding={false}>
        <p className="px-4 py-3 text-sm">
          Luna keeps this password on this Luna only. It is not stored in the backup file.
        </p>
      </Card>

      {warning && (
        <Callout tone="warning" surface="secondary">
          {warning}
        </Callout>
      )}
    </div>
  );
}

AppPasswordForm.propTypes = {
  value: PropTypes.shape({
    password: PropTypes.string,
    provider_name: PropTypes.string,
    help: PropTypes.object,
    warning: PropTypes.string,
    check: PropTypes.object,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
};
