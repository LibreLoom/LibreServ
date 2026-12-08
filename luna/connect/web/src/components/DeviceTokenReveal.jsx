import { useState } from "react";
import { Check, Copy } from "lucide-react";

import { adminApi } from "../context/AdminAuthContext.jsx";
import { formatDeviceToken } from "../lib/devicePairing.js";
import { Button } from "./ui/button.jsx";
import { Input } from "./ui/input.jsx";

/**
 * One saved device token in the staff console. The list only carries a hint;
 * the full token is fetched for this row after the staff password step-up.
 */
export default function DeviceTokenReveal({ deviceId, hint = "", canReveal = true }) {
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
    setPassword("");
    try {
      const data = await adminApi(
        `/admin/device-codes/${encodeURIComponent(deviceId)}/reveal`,
        { method: "POST", body: JSON.stringify({ password }), cache: "no-store" },
      );
      if (!data.device_token) throw new Error("Luna Connect did not return the device token. Try again.");
      setToken(formatDeviceToken(data.device_token));
      setPrompting(false);
    } catch (err) {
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
      /* clipboard may be blocked; the token is still on screen */
    }
  }

  function hide() {
    setToken("");
    setCopied(false);
    setError("");
  }

  const saved = token || (canReveal ? hint || "None" : hint ? `Hint ${hint}` : "Not saved");
  return (
    <div className="space-y-1" data-testid="device-token-reveal">
      <p className="font-mono text-sm break-all">{saved}</p>
      {!token && !canReveal ? (
        <p className="text-xs text-muted-foreground">
          Only a hint was saved. Mint a new token to show the full one.
        </p>
      ) : null}
      {token ? (
        <div className="flex flex-wrap gap-1">
          <Button type="button" size="sm" variant="ghost" onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy token"}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={hide}>
            Hide token
          </Button>
        </div>
      ) : null}
      {!token && canReveal && !prompting ? (
        <Button type="button" size="sm" variant="ghost" onClick={() => setPrompting(true)}>
          Show token
        </Button>
      ) : null}
      {prompting ? (
        <form className="space-y-1" onSubmit={reveal} aria-busy={busy}>
          <label className="block text-sm" htmlFor={`staff-password-${deviceId}`}>
            Staff password
            <Input
              id={`staff-password-${deviceId}`}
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
          <div className="flex flex-wrap gap-1">
            <Button type="submit" size="sm" loading={busy} disabled={!password}>
              Show token
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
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
          {error ? <p className="text-xs text-error" role="alert">{error}</p> : null}
        </form>
      ) : null}
      {!prompting && error ? <p className="text-xs text-error" role="alert">{error}</p> : null}
    </div>
  );
}
