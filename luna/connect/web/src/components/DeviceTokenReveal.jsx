import { useId, useState } from "react";
import { Check, Copy } from "lucide-react";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";

import { api } from "../api.js";
import { adminApi } from "../context/AdminAuthContext.jsx";
import { formatDeviceToken } from "../lib/devicePairing.js";
import { Button } from "./ui/button.jsx";
import { Input } from "./ui/input.jsx";
import { InlineError } from "./ui/inline-error.jsx";

/**
 * One saved device token. The list only carries a hint; the full token is
 * fetched for this row after a password step-up.
 *
 * audience="staff" is the admin console: adminApi, the staff password, and no
 * customer recovery path. audience="account" is this account's own token on
 * the Lunas page. compact puts the label, value, and actions on one row.
 */
export default function DeviceTokenReveal({
  deviceId,
  hint = "",
  canReveal = true,
  audience = "staff",
  compact = false,
}) {
  const [prompting, setPrompting] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const uid = useId().replace(/:/g, "");
  const passwordId = `device-token-password-${uid}`;
  const isAccount = audience === "account";

  async function reveal(event) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      const path = isAccount
        ? `/api/v1/devices/${encodeURIComponent(deviceId)}/reveal-device-token`
        : `/admin/device-tokens/${encodeURIComponent(deviceId)}/reveal`;
      const data = await (isAccount ? api : adminApi)(path, {
        method: "POST",
        body: JSON.stringify({ password }),
        cache: "no-store",
      });
      if (!data.device_token) throw new Error("Luna Connect did not return the device token. Try again.");
      setToken(formatDeviceToken(data.device_token));
      setPassword("");
      setPrompting(false);
    } catch (err) {
      setPassword("");
      setError(err.message || "Could not show the device token. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Copy did not work. Select the token and copy it yourself.");
    }
  }

  function hide() {
    setToken("");
    setCopied(false);
    setError("");
  }

  // A hint is never the token itself: label it as a hint wherever it shows,
  // so nobody copies the last characters onto a new Luna by mistake. When
  // neither is saved the value slot stays empty, never a sentence.
  const label = !token && hint ? "Device token hint" : "Device token";
  const value = token || hint || "";
  return (
    <div className={compact ? "space-y-2" : "space-y-1.5"} data-testid="device-token-reveal" data-audience={audience}>
      <div className={compact ? "flex flex-wrap items-center gap-2" : "space-y-1.5"}>
        <span className="block text-xs text-muted-foreground">{label}</span>
        {value ? (
          <span className="inline-flex max-w-full items-center break-all rounded-pill border border-border bg-muted px-2.5 py-0.5 font-mono text-sm">
            {value}
          </span>
        ) : null}
        {token ? (
          <>
            <Button type="button" size="sm" variant="outline" onClick={copy}>
              {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
              {copied ? "Copied" : "Copy token"}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={hide}>
              Hide token
            </Button>
          </>
        ) : null}
        {!token && canReveal && !prompting ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setPrompting(true)}>
            Show token
          </Button>
        ) : null}
      </div>
      {!token && !canReveal ? (
        <p className="text-sm text-muted-foreground">
          {isAccount ? (
            <>
              The full token is on Luna in{" "}
              <PathTrail steps={["Settings", "About", "Advanced", "Device token"]} />.
            </>
          ) : hint ? (
            "Only a hint was saved. Mint a new token to show the full one."
          ) : (
            "No token was saved. Mint a new token to get one."
          )}
        </p>
      ) : null}
      {prompting ? (
        <form className="space-y-2" onSubmit={reveal} aria-busy={busy}>
          <div className="space-y-1.5">
            <label className="block text-sm" htmlFor={passwordId}>
              {isAccount ? "Luna Connect password" : "Staff password"}
            </label>
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                setError("");
              }}
              required
              disabled={busy}
              autoFocus
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" loading={busy} disabled={!password}>
              Show token
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPassword("");
                setError("");
                setPrompting(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <InlineError className={compact ? "" : "text-xs"}>{error}</InlineError>
      ) : null}
    </div>
  );
}
