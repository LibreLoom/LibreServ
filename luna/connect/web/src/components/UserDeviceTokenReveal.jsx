import { useState } from "react";
import { Check, Copy } from "lucide-react";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";

import { api } from "../api.js";
import { formatDeviceToken } from "../lib/devicePairing.js";
import { Button } from "./ui/button.jsx";
import { Input } from "./ui/input.jsx";

/**
 * This account's device token on the Devices page. The list only carries a
 * hint; the full token is fetched for this Luna after the account password
 * step-up, and only for a Luna on this account.
 */
export default function UserDeviceTokenReveal({ deviceId, hint = "", canReveal = true }) {
  const [prompting, setPrompting] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  async function reveal(event) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      const data = await api(`/api/v1/devices/${encodeURIComponent(deviceId)}/reveal-device-token`, {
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
  // so nobody copies the last characters onto a new Luna by mistake.
  const valueLabel = !token && hint ? "Device token hint" : "Device token";
  const saved = token || (hint ? hint : canReveal ? "No hint is saved here. Use Show token to see the full token." : "No token or hint is saved here.");
  return (
    <div
      className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
      data-testid="luna-device-token"
    >
      <div className="space-y-1">
        <p className="font-mono text-sm">{valueLabel}</p>
        <p className="font-mono text-sm break-all">{saved}</p>
        {!token && !canReveal ? (
          <p className="text-sm text-muted-foreground">
            {hint ? "Only a hint was saved here. " : null}Find the full token on Luna in{" "}
            <PathTrail steps={["Settings", "About", "Advanced", "Device token"]} />.
          </p>
        ) : null}
      </div>
      {token ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy token"}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={hide}>
            Hide token
          </Button>
        </div>
      ) : null}
      {!token && canReveal && !prompting ? (
        <Button type="button" size="sm" variant="outline" onClick={() => setPrompting(true)}>
          Show token
        </Button>
      ) : null}
      {prompting ? (
        <form className="space-y-3" onSubmit={reveal} aria-busy={busy}>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Enter your Luna Connect account password to show this token.
          </p>
          <label htmlFor={`account-password-${deviceId}`} className="block text-sm">
            Luna Connect password
            <Input
              id={`account-password-${deviceId}`}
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
          </label>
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
          {error ? <p className="text-sm text-error" role="alert">{error}</p> : null}
        </form>
      ) : null}
      {!prompting && error ? <p className="text-sm text-error" role="alert">{error}</p> : null}
    </div>
  );
}
