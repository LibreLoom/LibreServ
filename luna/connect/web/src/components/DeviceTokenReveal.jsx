import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Eye, X } from "lucide-react";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_EXIT } from "@libreloom/ui/motion/index.js";

import { api } from "../api.js";
import { cn } from "../lib/utils.js";
import { adminApi } from "../context/AdminAuthContext.jsx";
import { formatDeviceToken } from "../lib/devicePairing.js";
import { Button } from "./ui/button.jsx";
import { Input } from "./ui/input.jsx";
import { InlineError } from "./ui/inline-error.jsx";
import EmailConfirmAction from "./EmailConfirmAction.jsx";

/**
 * One saved device token. The list only carries a hint; the full token is
 * fetched for this row after a step-up.
 *
 * audience="staff" is the admin console: adminApi and the staff password.
 * audience="account" is this account's own token on the Lunas page: email
 * confirmation (the shared stepUp hook) replaces the password. compact puts
 * the label, value, and actions on one row. dialog opens the step-up and the
 * revealed token in a modal instead of expanding the surrounding row or section.
 */
export default function DeviceTokenReveal({
  deviceId,
  hint = "",
  canReveal = true,
  audience = "staff",
  compact = false,
  dialog = false,
  showLabel = true,
  context = "",
  stepUp = null,
}) {
  const [open, setOpen] = useState(false);
  const [prompting, setPrompting] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const uid = useId().replace(/:/g, "");
  const passwordId = `device-token-password-${uid}`;
  const titleId = `device-token-title-${uid}`;
  const descriptionId = `device-token-description-${uid}`;
  const dialogRef = useRef(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const dialogPresence = usePresence(open, { exit: M3_EXIT.dialog });
  const isAccount = audience === "account";

  function resetDialog() {
    setPrompting(false);
    setPassword("");
    setToken("");
    setError("");
    setCopied(false);
  }

  function closeDialog() {
    if (busy) return;
    setOpen(false);
  }
  const closeDialogRef = useRef(closeDialog);
  closeDialogRef.current = closeDialog;

  useEffect(() => {
    if (!dialog || !open) return undefined;
    function onKeyDown(event) {
      if (event.key === "Escape" && !busyRef.current) closeDialogRef.current();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [dialog, open]);

  useEffect(() => {
    if (!dialog || !open || !dialogPresence.present) return undefined;
    const previous = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [dialog, open, dialogPresence.present]);

  async function revealAccount() {
    setError("");
    try {
      const data = await api(`/api/v1/devices/${encodeURIComponent(deviceId)}/reveal-device-token`, {
        method: "POST",
        body: "{}",
        cache: "no-store",
      });
      if (!data.device_token) throw new Error("Luna Connect did not return the device token. Try again.");
      setToken(formatDeviceToken(data.device_token));
      setPrompting(false);
    } catch (err) {
      setError(err.message || "Could not show the device token. Try again.");
      throw err;
    }
  }

  async function revealStaff(event) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      const data = await adminApi(`/admin/device-tokens/${encodeURIComponent(deviceId)}/reveal`, {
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

  if (dialog) {
    const dialogMeta =
      context || hint ? (
        <p id={descriptionId} className="text-sm text-muted-foreground">
          {context ? (
            <>
              Order reference <InlinePill>{context}</InlinePill>
            </>
          ) : null}
          {context && hint ? " · " : null}
          {hint ? (
            <>
              Hint <InlinePill>{hint}</InlinePill>
            </>
          ) : null}
        </p>
      ) : null;

    return (
      <div
        className={showLabel ? "space-y-1.5" : ""}
        data-testid="device-token-reveal"
        data-audience={audience}
        data-presentation="dialog"
      >
        {showLabel ? (
          <span className="block text-xs text-muted-foreground">
            {hint ? "Device token hint" : "Device token"}
          </span>
        ) : null}
        <div className="flex flex-nowrap items-center gap-2">
          {hint ? (
            <span className="inline-flex max-w-full items-center break-all rounded-pill border border-border bg-muted px-2.5 py-0.5 font-mono text-sm">
              {hint}
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">Not set</span>
          )}
          {canReveal ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                resetDialog();
                setOpen(true);
              }}
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              Show token
            </Button>
          ) : null}
        </div>
        {!canReveal ? (
          <p className="text-sm text-muted-foreground">
            {hint
              ? "Only a hint was saved. Mint a new token to show the full one."
              : "No token was saved. Mint a new token to get one."}
          </p>
        ) : null}
        {dialogPresence.present
          ? createPortal(
              <div
                className={cn(
                  "fixed inset-0 z-50 flex items-center justify-center p-4",
                  dialogPresence.state === "closed" && "pointer-events-none",
                )}
                data-state={dialogPresence.state}
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget && dialogPresence.state === "open") closeDialog();
                }}
              >
                <div
                  aria-hidden="true"
                  data-state={dialogPresence.state}
                  className="m-scrim pointer-events-none absolute inset-0 bg-foreground/50 dark:bg-background/70"
                />
                <div
                  ref={dialogRef}
                  role="dialog"
                  aria-modal="true"
                  aria-hidden={dialogPresence.state === "closed" || undefined}
                  aria-labelledby={titleId}
                  aria-describedby={dialogMeta ? descriptionId : undefined}
                  aria-busy={busy || undefined}
                  inert={dialogPresence.state === "closed" || undefined}
                  tabIndex={-1}
                  data-state={dialogPresence.state}
                  className={cn(
                    "m-dialog relative z-10 w-full max-w-md space-y-4 rounded-large-element border border-border bg-card p-6 text-card-foreground outline-none",
                    dialogPresence.state === "closed" && "pointer-events-none",
                  )}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0 space-y-1">
                      <h2 id={titleId} className="font-mono text-lg break-words">
                        {token ? "Device token" : "Show device token"}
                      </h2>
                      {dialogMeta}
                    </div>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Close"
                      disabled={busy}
                      onClick={closeDialog}
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                  {token ? (
                    <div className="space-y-4">
                      <div className="rounded-large-element border border-border bg-muted p-4">
                        <p className="break-all font-mono text-base">{token}</p>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Closing this dialog hides the token again.
                      </p>
                      {error ? <InlineError>{error}</InlineError> : null}
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button type="button" variant="outline" onClick={closeDialog}>
                          Done
                        </Button>
                        <Button type="button" onClick={copy}>
                          {copied ? (
                            <Check className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Copy className="h-4 w-4" aria-hidden="true" />
                          )}
                          {copied ? "Copied" : "Copy token"}
                        </Button>
                      </div>
                    </div>
                  ) : isAccount ? (
                    <EmailConfirmAction
                      stepUp={stepUp}
                      prompt="We'll email a link to confirm this browser before showing the token."
                      actionLabel="Show token"
                      onAction={revealAccount}
                      onCancel={closeDialog}
                      cancelLabel="Cancel"
                    />
                  ) : (
                    <form className="space-y-4" onSubmit={revealStaff} aria-busy={busy}>
                      <div className="space-y-1.5">
                        <label className="block text-sm" htmlFor={passwordId}>
                          Staff password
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
                      {error ? <InlineError>{error}</InlineError> : null}
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={closeDialog}
                        >
                          Cancel
                        </Button>
                        <Button type="submit" loading={busy} disabled={!password}>
                          Show token
                        </Button>
                      </div>
                    </form>
                  )}
                </div>
              </div>,
              document.body,
            )
          : null}
      </div>
    );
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
        isAccount ? (
          <EmailConfirmAction
            stepUp={stepUp}
            prompt="We'll email a link to confirm this browser before showing the token."
            actionLabel="Show token"
            onAction={revealAccount}
            onCancel={() => {
              setError("");
              setPrompting(false);
            }}
          />
        ) : (
          <form className="space-y-2" onSubmit={revealStaff} aria-busy={busy}>
            <div className="space-y-1.5">
              <label className="block text-sm" htmlFor={passwordId}>
                Staff password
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
        )
      ) : null}
      {error ? (
        <InlineError className={compact ? "" : "text-xs"}>{error}</InlineError>
      ) : null}
    </div>
  );
}
