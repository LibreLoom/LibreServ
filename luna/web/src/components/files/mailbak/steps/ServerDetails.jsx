// Server details for a provider Luna could not name (self-hosted mail and
// small providers). The wizard or the settings card around it draws the card.
import { useEffect, useRef } from "react";
import PropTypes from "prop-types";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { HelpLink } from "./AppPasswordForm.jsx";

const INPUT_CLASS =
  "w-full rounded-pill border border-transparent surface-primary px-5 py-2 outline-none focus:border-accent";
const SECURITY_OPTIONS = [{ value: "tls", label: "SSL/TLS" }];

/**
 * @param {{
 *   value: {
 *     address?: string,
 *     host?: string,
 *     port?: number | string,
 *     security?: string,
 *     username?: string,
 *     password?: string,
 *     provider_name?: string,
 *     help?: any,
 *     server?: { host?: string, port?: number, security?: string },
 *     check?: any,
 *   },
 *   onChange: (patch: any) => void,
 * }} props
 */
export default function ServerDetails({ value, onChange }) {
  const check = value.check || {};
  const server = value.server || check.server || {};
  const address = value.address || check.address || "";
  const providerName = value.provider_name || check.provider_name || "your mail provider";
  const help = value.help || check.help || null;
  const seeded = useRef(false);
  // Whether the form opened with server details from the backup, rather than
  // a guess from the address or a blank form.
  const prefilled = useRef(Boolean(value.host && value.port));

  // Fill the guess from the address check once, then leave every field alone:
  // the person may deliberately change a value and must not have it reset.
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    const patch = {};
    if (!value.host && server.host) patch.host = server.host;
    if (!value.port && server.port) patch.port = server.port;
    if (!value.security && server.security) patch.security = server.security;
    if (!value.username && address) patch.username = address;
    if (Object.keys(patch).length) onChange(patch);
  }, [
    address,
    onChange,
    server.host,
    server.port,
    server.security,
    value.host,
    value.port,
    value.security,
    value.username,
  ]);

  return (
    <div className="space-y-3">
      <p className="text-sm">
        {prefilled.current
          ? "The server details saved with this backup. Change anything that is wrong."
          : server.host
            ? "Luna's best guess from your domain. Change anything that is wrong."
            : "Enter the server details for your mail."}
      </p>

      <div className="flex gap-3">
        <div className="min-w-0 flex-1">
          <FieldLabel htmlFor="mailbak-server-host" surface="secondary">
            Server
          </FieldLabel>
          <input
            id="mailbak-server-host"
            type="text"
            autoComplete="off"
            className={INPUT_CLASS}
            value={value.host || ""}
            onChange={(event) => onChange({ host: event.target.value })}
          />
        </div>
        <div className="w-[90px] shrink-0">
          <FieldLabel htmlFor="mailbak-server-port" surface="secondary">
            Port
          </FieldLabel>
          <input
            id="mailbak-server-port"
            type="number"
            inputMode="numeric"
            className={INPUT_CLASS}
            value={value.port ?? ""}
            onChange={(event) =>
              onChange({ port: event.target.value === "" ? undefined : Number(event.target.value) })
            }
          />
        </div>
      </div>

      <div className="flex gap-3">
        <div className="min-w-0 flex-1">
          <FieldLabel htmlFor="mailbak-server-security" surface="secondary">
            Security
          </FieldLabel>
          <Dropdown
            id="mailbak-server-security"
            options={SECURITY_OPTIONS}
            value={value.security || "tls"}
            onChange={(security) => onChange({ security })}
            bg="primary"
            fullWidth
            label="Security"
          />
        </div>
        <div className="min-w-0 flex-1">
          <FieldLabel htmlFor="mailbak-server-username" surface="secondary">
            Username
          </FieldLabel>
          <input
            id="mailbak-server-username"
            type="text"
            autoComplete="off"
            className={INPUT_CLASS}
            value={value.username || ""}
            onChange={(event) => onChange({ username: event.target.value })}
          />
        </div>
      </div>

      <div>
        <FieldLabel htmlFor="mailbak-server-password" surface="secondary">
          Password
        </FieldLabel>
        <input
          id="mailbak-server-password"
          type="password"
          autoComplete="off"
          className={INPUT_CLASS}
          value={value.password || ""}
          onChange={(event) => onChange({ password: event.target.value })}
        />
      </div>

      <HelpLink help={help} providerName={providerName} />
    </div>
  );
}

ServerDetails.propTypes = {
  value: PropTypes.shape({
    address: PropTypes.string,
    host: PropTypes.string,
    port: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
    security: PropTypes.string,
    username: PropTypes.string,
    password: PropTypes.string,
    provider_name: PropTypes.string,
    help: PropTypes.object,
    server: PropTypes.object,
    check: PropTypes.object,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
};
