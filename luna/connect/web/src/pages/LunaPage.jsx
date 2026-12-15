import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Copy, ExternalLink } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";

import { api } from "../api.js";
import DeviceTokenReveal from "../components/DeviceTokenReveal.jsx";
import { Layout } from "../components/Layout.jsx";
import { Badge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { Input } from "../components/ui/input.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { InlineNotice } from "../components/ui/inline-notice.jsx";
import { Label } from "../components/ui/label.jsx";
import { PageHeader } from "../components/ui/page-header.jsx";
import { ProgressBar } from "../components/ui/progress.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { InfoHint } from "../components/ui/Tooltip.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { listLunas } from "../lib/cloudSource.js";
import { formatWhen } from "../lib/cloudTree.js";

const PUBLIC_ZONE = "luna.servers.libreloom.org";
const DEVICE_STATES = new Set(["unbound", "pairing", "bound", "revoked"]);

function subdomainOf(hostname) {
  const suffix = `.${PUBLIC_ZONE}`;
  return hostname && hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : "";
}

function ChangeAddressForm({ deviceId, hostname, onSaved, onCancel }) {
  const current = subdomainOf(hostname);
  const [name, setName] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trimmed = name.trim().toLowerCase();
  const uid = useId().replace(/:/g, "");
  const inputId = `luna-address-name-${uid}`;
  const hintId = `luna-address-hint-${uid}`;

  async function save(e) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api(`/api/v1/devices/${encodeURIComponent(deviceId)}/domain`, {
        method: "POST",
        body: JSON.stringify({ subdomain: trimmed }),
      });
      await onSaved(`${trimmed}.${PUBLIC_ZONE}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
      data-testid="luna-change-address"
      onSubmit={save}
    >
      <Label htmlFor={inputId}>New address</Label>
      <ShakeTarget shake={error} loading={busy} className="space-y-2">
        <Input
          id={inputId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="kitchen"
          maxLength={32}
          autoFocus
          aria-invalid={error ? "true" : undefined}
          aria-describedby={hintId}
        />
        <p className="break-all rounded-large-element border border-border bg-card px-3 py-2 font-mono text-sm">
          {trimmed ? `${trimmed}.${PUBLIC_ZONE}` : `kitchen.${PUBLIC_ZONE}`}
        </p>
      </ShakeTarget>
      <p id={hintId} className="text-sm leading-relaxed text-muted-foreground">
        Use 3 to 32 letters, numbers, or dashes. The old address stops working at once, and Luna moves to the new one within about 5 minutes.
      </p>
      {error && (
        <InlineError>{error}</InlineError>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        <Button type="submit" loading={busy} disabled={trimmed.length < 3 || trimmed === current}>
          Change address
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Keep current address
        </Button>
      </div>
    </form>
  );
}

function DeviceStatusRow({ online, status, needsReconnect }) {
  const label = needsReconnect
    ? "Waiting to reconnect"
    : status === "pairing"
      ? "Pairing"
      : status === "revoked"
        ? "Reconnect required"
        : status === "bound"
          ? online
            ? "Online"
            : "Offline"
          : "Not paired";
  const dot = needsReconnect || status === "pairing" || (status === "bound" && !online)
    ? "bg-warning"
    : status === "revoked"
      ? "bg-error"
      : status === "bound"
        ? "bg-success"
        : "bg-muted-foreground";
  return (
    <div
      className="inline-flex items-center gap-2 rounded-pill border border-border bg-muted px-2.5 py-0.5 text-xs text-foreground"
      data-testid="luna-device-status"
    >
      <span className={`size-2 rounded-pill ${dot}`} aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

function HostnameHero({ hostname, copied, onCopy }) {
  return (
    <div
      className="rounded-large-element bg-muted border border-border p-5 sm:p-6 text-foreground"
      data-testid="luna-hostname-hero"
    >
      <p className="font-mono text-xs text-muted-foreground mb-3">
        Public address
      </p>
      <div className="flex items-start gap-3">
        <a
          href={`https://${hostname}`}
          target="_blank"
          rel="noreferrer"
          className="font-mono text-xl sm:text-2xl break-all flex-1 min-w-0 text-foreground hover:underline motion-safe:transition-colors"
        >
          {hostname}
        </a>
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0"
          onClick={() => onCopy(hostname, "hostname")}
          aria-label="Copy address"
        >
          {copied === "hostname" ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

/**
 * Every trigger stays mounted; one that has its panel open is disabled in
 * place, so the toolbar never reflows or loses an action under the pointer.
 */
function DeviceToolbar({
  hostname,
  action,
  quietAction,
  showResetTunnel,
  resetTunnelDisabled,
  onResetTunnel,
  onChangeAddress,
  changeAddressDisabled,
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-2 pt-4 border-t border-border"
      data-testid="luna-device-toolbar"
    >
      {hostname ? (
        <Button variant="secondary" size="sm" asChild>
          <a href={`https://${hostname}`} target="_blank" rel="noreferrer">
            <ExternalLink className="h-4 w-4" />
            Open Luna
          </a>
        </Button>
      ) : null}
      {hostname ? (
        <Button variant="outline" size="sm" disabled={changeAddressDisabled} onClick={onChangeAddress}>
          Change address
        </Button>
      ) : null}
      {showResetTunnel ? (
        <Button variant="outline" size="sm" disabled={resetTunnelDisabled} onClick={onResetTunnel}>
          Reset tunnel link
        </Button>
      ) : null}
      {action ? (
        <Button
          variant={action.tone === "danger" ? "destructive" : "outline"}
          size="sm"
          disabled={action.disabled}
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      ) : null}
      {quietAction ? (
        <Button variant="ghost" size="sm" disabled={quietAction.disabled} onClick={quietAction.onClick}>
          {quietAction.label}
        </Button>
      ) : null}
    </div>
  );
}

/** One row per cloud backup identity, so a new identity (a reset or a restore) can list a past Luna more than once. */
function PastLunasCard({ lunas }) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);

  return (
    <Card className="mt-6 p-0" data-testid="past-lunas">
      <h3 className="font-mono text-lg">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full flex-wrap items-center justify-between gap-3 px-6 py-4 text-left motion-safe:transition-colors hover:bg-border active:scale-[0.99]"
        >
          <span className="flex flex-wrap items-center gap-2">
            <span>Past Lunas</span>
            <Badge variant="outline">{lunas.length}</Badge>
          </span>
          <ChevronDown
            className={`size-4 shrink-0 text-muted-foreground motion-safe:transition-transform ${open ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </button>
      </h3>
      <div id={bodyId} hidden={!open} className="space-y-3 border-t border-border px-6 py-4">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Lunas that are no longer linked to this account. Their cloud backups stay only while payment for that Luna is on.
        </p>
        {lunas.map((luna) => {
          const unlinkedAt = Number(luna.unlinked_at || 0);
          return (
            <div
              key={luna.luna_id}
              className="flex flex-wrap items-center justify-between gap-3"
              data-testid={`past-luna-${luna.luna_id}`}
            >
              <span className="min-w-0 space-y-1">
                <span className="block font-mono text-sm break-all">{luna.name || "Luna"}</span>
                {luna.before_reset || unlinkedAt > 0 ? (
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    {luna.before_reset ? <Badge variant="warning">Earlier setup</Badge> : null}
                    {unlinkedAt > 0 ? (
                      <span className="inline-flex flex-wrap items-center gap-x-1.5">
                        <span className="text-muted-foreground">Disconnected</span>
                        <span className="font-mono text-sm">{formatWhen(unlinkedAt)}</span>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
              {Number(luna.size || 0) > 0 || Number(luna.last_backup_at || 0) > 0 ? (
                <Button variant="outline" size="sm" asChild>
                  <Link to={`/backups?luna=${encodeURIComponent(luna.luna_id)}`}>View backups</Link>
                </Button>
              ) : (
                <span className="text-sm text-muted-foreground">No cloud backups are stored for this Luna.</span>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function AddLunaSection() {
  return (
    <Card className="mt-6" data-testid="add-a-luna">
      <CardHeader>
        <CardTitle>Add a Luna</CardTitle>
        <CardDescription>
          Set up another Luna on this account. Each Luna keeps its own address, backups, and payment.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="flex flex-col sm:flex-row gap-2">
          <Button asChild>
            <Link to="/onboarding?add=1">Set up another Luna</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link to="/diyonboarding?add=1">Add a Luna I installed myself</Link>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function lunaTitle(luna, entry, lunaNumber, hostname = luna?.hostname) {
  return entry?.name || luna?.name || subdomainOf(hostname) || (lunaNumber ? `Luna ${lunaNumber}` : "Luna");
}

/**
 * One account-level home for every token. Showing a token is rare, so it
 * lives here instead of in each Luna card's body.
 */
function DeviceTokensCard({ rows }) {
  return (
    <Card className="mt-6" data-testid="device-tokens">
      <CardHeader>
        <CardTitle>Device tokens</CardTitle>
        <CardDescription>Show a Luna's device token with your account password.</CardDescription>
      </CardHeader>
      <CardContent className="divide-y divide-border">
        {rows.map(({ device, name }) => (
          <div
            key={device.id}
            className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
            data-testid="luna-device-token"
          >
            <span className="min-w-0 break-all font-mono text-sm sm:pt-0.5">{name}</span>
            <div className="min-w-0 sm:max-w-[65%]">
              <DeviceTokenReveal
                audience="account"
                compact
                deviceId={device.id}
                hint={device.device_token_hint || ""}
                canReveal={device.can_reveal_device_token !== false}
              />
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function DeviceCard({ device: luna, entry, me, lunaNumber, onRemoved, onReload, onRefreshMe, onLoadPast }) {
  const navigate = useNavigate();
  const [error, setError] = useState("");
  const [disconnecting, setDisconnecting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [cancelingPairing, setCancelingPairing] = useState(false);
  const [confirmCancelPairing, setConfirmCancelPairing] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [recoverPassword, setRecoverPassword] = useState("");
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reopenPassword, setReopenPassword] = useState("");
  const [copied, setCopied] = useState(null);
  const [changingAddress, setChangingAddress] = useState(false);
  const [addressNotice, setAddressNotice] = useState("");
  const [confirmResetTunnel, setConfirmResetTunnel] = useState(false);
  const [resettingTunnel, setResettingTunnel] = useState(false);
  const [turnOffPayment, setTurnOffPayment] = useState(false);
  const reopenRequested = useRef(false);
  const lastState = useRef(null);
  const uid = useId().replace(/:/g, "");
  const recoverPasswordId = `luna-recover-password-${uid}`;
  const reopenPasswordId = `luna-reopen-password-${uid}`;

  const state = luna && DEVICE_STATES.has(luna.state) ? luna.state : null;
  const stateUnavailable = Boolean(luna && !state);
  const canDisconnect = state === "bound";
  const pairingID = state === "pairing" && luna?.pairing_id ? String(luna.pairing_id) : "";
  const canCancelPairing = Boolean(pairingID);
  const needsReconnect = state === "bound" && luna?.needs_reconnect === true;
  const canReopenPairing = state === "bound" || (state === "pairing" && luna?.pairing_reopen === true);
  // This Luna's own entry billing wins; the legacy account fields are only a fallback.
  const billing = entry || me || {};
  const paysForBackups = Boolean(billing?.has_card || billing?.billing_status === "active");
  const publicHostname = state === "bound" ? (luna?.hostname || entry?.hostname || "") : "";
  const boundComplete = Boolean(publicHostname);
  // Resume is this Luna's own entry progress only. The account-level legacy
  // step describes whichever Luna it was written for, so per-card banners
  // must never fall back to it (every card would claim the same setup).
  const resumePath = entry?.onboarding_path || (luna?.kind === "diy" ? "diy" : "official");
  const resumeStep = entry?.onboarding_step || "";
  const resumeBase = resumePath === "diy" ? "/diyonboarding" : "/onboarding";
  const needsResume = Boolean(
    entry && resumeStep && resumeStep !== "done" && !boundComplete
    && state !== "pairing" && state !== "revoked" && !stateUnavailable,
  );
  const resumeHref = `${resumeBase}?add=1&resume_device=${encodeURIComponent(luna.id)}`;
  const cardTitle = lunaTitle(luna, entry, lunaNumber, publicHostname);
  const purgeAfter = Number(entry?.backup_purge_after || 0);

  useEffect(() => {
    if (!canDisconnect) {
      setConfirmDisconnect(false);
      setTurnOffPayment(false);
    }
    if (!canCancelPairing) setConfirmCancelPairing(false);
    if (state !== "revoked") {
      setRecoverOpen(false);
      setRecoverPassword("");
    }
    if (!canReopenPairing) {
      setReopenOpen(false);
      setReopenPassword("");
      setConfirmResetTunnel(false);
    }
  }, [canDisconnect, canCancelPairing, state, canReopenPairing]);

  useEffect(() => {
    const previous = lastState.current;
    lastState.current = state;
    if (!reopenRequested.current || previous !== "pairing" || state === "pairing") return;
    reopenRequested.current = false;
    setAddressNotice(luna?.online ? "" : "Pairing closed. Turn Luna on, connect it to the internet, then pair it again.");
  }, [state, luna]);

  async function disconnect(cancelBilling = false) {
    if (!luna || !canDisconnect) return;
    setError("");
    setDisconnecting(true);
    try {
      await api(`/api/v1/devices/${encodeURIComponent(luna.id)}`, {
        method: "DELETE",
        ...(cancelBilling ? { body: JSON.stringify({ cancel_billing: true }) } : {}),
      });
      await onRemoved?.(luna.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setDisconnecting(false);
    }
  }

  async function cancelPairing() {
    if (!canCancelPairing) return;
    setError("");
    setCancelingPairing(true);
    try {
      await api(`/api/v1/devices/pair/${encodeURIComponent(pairingID)}`, { method: "DELETE" });
      setConfirmCancelPairing(false);
      reopenRequested.current = false;
      await onReload?.();
      setAddressNotice("Pairing closed. Pair this Luna again.");
    } catch (err) {
      setError(err.message);
    } finally {
      setCancelingPairing(false);
    }
  }

  async function recover(event) {
    event.preventDefault();
    if (!luna || state !== "revoked" || !recoverPassword) return;
    setError("");
    setRecovering(true);
    try {
      const result = await api(`/api/v1/devices/${encodeURIComponent(luna.id)}/recover`, {
        method: "POST",
        body: JSON.stringify({ password: recoverPassword }),
        cache: "no-store",
      });
      if (!result?.pairing_id) {
        throw new Error("Luna Connect did not start recovery. Try again.");
      }
      setRecoverOpen(false);
      setRecoverPassword("");
      setAddressNotice("Reconnect started. Luna needs to finish pairing on your home network.");
      await onReload?.();
      await onRefreshMe?.();
      await onLoadPast?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setRecovering(false);
    }
  }

  async function reopenPairing(event) {
    event.preventDefault();
    if (!luna || !canReopenPairing || !reopenPassword) return;
    setError("");
    setReopening(true);
    try {
      const result = await api(`/api/v1/devices/${encodeURIComponent(luna.id)}/reopen-pairing`, {
        method: "POST",
        body: JSON.stringify({ password: reopenPassword }),
        cache: "no-store",
      });
      if (!result?.pairing_id) {
        throw new Error("Luna Connect did not reopen pairing. Try again.");
      }
      setReopenOpen(false);
      setReopenPassword("");
      reopenRequested.current = true;
      setAddressNotice("Pairing reopened. Your Luna pairs on its own within ten minutes.");
      await onReload?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setReopening(false);
    }
  }

  async function resetTunnel() {
    if (!luna) return;
    setError("");
    setResettingTunnel(true);
    try {
      await api(`/api/v1/devices/${encodeURIComponent(luna.id)}/regenerate-tunnel`, { method: "POST", body: "{}" });
      setConfirmResetTunnel(false);
      setAddressNotice("Tunnel link reset. Luna picks it up within about 5 minutes.");
    } catch (err) {
      setError(err.message);
    } finally {
      setResettingTunnel(false);
    }
  }

  async function copyText(text, target) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(target);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError("Could not copy. Select the text and copy it yourself.");
    }
  }

  const description = needsReconnect
    ? "Luna has not reconnected yet. Pair it again when Luna is ready."
    : state === "pairing"
      ? "Luna is waiting to finish pairing."
      : state === "revoked"
        ? "Reconnect this Luna to use remote access and cloud backup again."
        : state === "bound"
          ? "This Luna is connected to your account."
          : state === "unbound"
            ? "This Luna is not paired to your account."
            : "Luna Connect could not read this Luna's status.";

  // One panel at a time. Its trigger stays mounted, disabled in place.
  const panelOpen = recoverOpen || reopenOpen || confirmDisconnect || confirmCancelPairing
    || confirmResetTunnel || changingAddress;

  const toolbarAction = canCancelPairing
    ? {
        label: "Cancel pairing",
        tone: "default",
        disabled: panelOpen,
        onClick: () => {
          setError("");
          setReopenOpen(false);
          setReopenPassword("");
          setConfirmCancelPairing(true);
        },
      }
    : canDisconnect
      ? {
          label: "Disconnect",
          tone: "danger",
          disabled: panelOpen,
          onClick: () => {
            setError("");
            setTurnOffPayment(false);
            setReopenOpen(false);
            setReopenPassword("");
            setConfirmDisconnect(true);
          },
        }
      : state === "revoked"
        ? {
            label: "Reconnect",
            tone: "default",
            disabled: panelOpen,
            onClick: () => {
              setError("");
              setReopenOpen(false);
              setReopenPassword("");
              setRecoverPassword("");
              setRecoverOpen(true);
            },
          }
        : state === "unbound"
          ? {
              label: "Pair this Luna",
              tone: "default",
              disabled: panelOpen,
              onClick: () => {
                const base = luna?.kind === "diy" ? "/diyonboarding" : "/onboarding";
                navigate(`${base}?add=1&resume_device=${encodeURIComponent(luna.id)}`);
              },
            }
          : null;

  const quietAction = canReopenPairing
    ? {
        label: needsReconnect ? "Reopen pairing" : "Pair this Luna again",
        disabled: panelOpen,
        onClick: () => {
          setError("");
          setAddressNotice("");
          setConfirmDisconnect(false);
          setTurnOffPayment(false);
          setConfirmCancelPairing(false);
          setRecoverOpen(false);
          setRecoverPassword("");
          setReopenPassword("");
          setReopenOpen(true);
        },
      }
    : null;

  return (
    <>
      {needsResume && (
        <InlineNotice className="mb-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm leading-relaxed">
              Finish setup for {cardTitle}.
            </p>
            <Button asChild size="sm">
              <Link to={resumeHref}>Resume setup</Link>
            </Button>
          </div>
        </InlineNotice>
      )}
      <Card className="mb-6" data-testid="luna-device-card" data-device-id={luna.id}>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{cardTitle}</CardTitle>
            {!stateUnavailable ? (
              <DeviceStatusRow online={!needsReconnect && Boolean(luna.online)} status={state} needsReconnect={needsReconnect} />
            ) : null}
          </div>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <InlineError>{error}</InlineError>
          )}
          {stateUnavailable ? (
            <InlineError data-testid="luna-state-unavailable">
              <div className="space-y-3">
                <p>Luna Connect could not read this Luna&apos;s status. Refresh and try again.</p>
                <Button type="button" variant="outline" size="sm" onClick={() => onReload?.()}>Try again</Button>
              </div>
            </InlineError>
          ) : (
            <div className="space-y-4">
              {publicHostname ? (
                <HostnameHero
                  hostname={publicHostname}
                  copied={copied}
                  onCopy={copyText}
                />
              ) : (
                <div
                  className="rounded-large-element border border-dashed border-border px-5 py-4"
                  data-testid="luna-hostname-pending"
                >
                  <p className="text-sm text-muted-foreground">
                    {state === "revoked"
                      ? "Reconnect this Luna before using remote access or cloud backup."
                      : state === "pairing"
                        ? "Waiting for Luna to finish pairing. Keep Luna on and connected to the internet."
                        : state === "bound"
                          ? "Paired, but no address yet."
                          : "This Luna is not paired to your account."}
                  </p>
                </div>
              )}

              <DeviceToolbar
                hostname={publicHostname}
                action={toolbarAction}
                quietAction={quietAction}
                showResetTunnel={Boolean(publicHostname)}
                resetTunnelDisabled={panelOpen || resettingTunnel}
                onResetTunnel={() => {
                  setError("");
                  setConfirmResetTunnel(true);
                }}
                onChangeAddress={() => {
                  setAddressNotice("");
                  setChangingAddress(true);
                }}
                changeAddressDisabled={panelOpen}
              />

              {confirmResetTunnel && (
                <div
                  className="space-y-3 rounded-large-element border border-border bg-muted px-4 py-4"
                  data-testid="luna-reset-tunnel-confirm"
                >
                  <h4 className="font-mono text-sm">Reset tunnel link?</h4>
                  <p className="text-sm leading-relaxed text-foreground">
                    {cardTitle} gets a new tunnel link. Remote access stops until Luna picks it up, within about 5 minutes.
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button loading={resettingTunnel} onClick={resetTunnel}>
                      Reset tunnel link
                    </Button>
                    <Button variant="outline" disabled={resettingTunnel} onClick={() => setConfirmResetTunnel(false)}>
                      Keep current link
                    </Button>
                  </div>
                </div>
              )}

              {confirmCancelPairing && canCancelPairing && (
                <div
                  className="space-y-3 rounded-large-element border border-border bg-muted px-4 py-4"
                  data-testid="luna-cancel-pairing-confirm"
                >
                  <h4 className="font-mono text-sm">Cancel pairing?</h4>
                  <p className="text-sm leading-relaxed text-foreground">
                    {luna?.pairing_reopen === true
                      ? "This closes pairing again. This Luna stays on your account with its name and address."
                      : "This stops pairing. This Luna leaves your account, and you can pair it again later with its device token."}
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button loading={cancelingPairing} onClick={cancelPairing}>
                      Cancel pairing
                    </Button>
                    <Button variant="outline" disabled={cancelingPairing} onClick={() => setConfirmCancelPairing(false)}>
                      Keep pairing
                    </Button>
                  </div>
                </div>
              )}

              {confirmDisconnect && canDisconnect && (
                <div
                  className="space-y-3 rounded-large-element border border-border bg-muted px-4 py-4"
                  data-testid="luna-disconnect-confirm"
                >
                  <h4 className="font-mono text-sm">Disconnect this Luna?</h4>
                  <p className="text-sm leading-relaxed text-foreground">
                    {purgeAfter > 0
                      ? `Disconnecting ${cardTitle} does not stop the delete date. Its cloud copies are deleted on ${formatWhen(purgeAfter)} unless you turn payment back on.`
                      : paysForBackups
                        ? `Disconnecting ${cardTitle} keeps its cloud backups and payment on.`
                        : `This disconnects ${cardTitle} from your account. You can pair it again with its device token.`}
                  </p>
                  {paysForBackups ? (
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                        checked={turnOffPayment}
                        disabled={disconnecting}
                        onChange={(event) => setTurnOffPayment(event.target.checked)}
                      />
                      Also turn off payment and delete this Luna&apos;s cloud copies.
                    </label>
                  ) : null}
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button
                      variant="destructive"
                      loading={disconnecting}
                      onClick={() => disconnect(paysForBackups && turnOffPayment)}
                    >
                      Disconnect
                    </Button>
                    <Button variant="outline" disabled={disconnecting} onClick={() => {
                      setConfirmDisconnect(false);
                      setTurnOffPayment(false);
                    }}>
                      Keep this Luna
                    </Button>
                  </div>
                </div>
              )}

              {recoverOpen && state === "revoked" ? (
                <form
                  className="space-y-3 rounded-large-element border border-border bg-muted px-4 py-4"
                  data-testid="luna-recover-form"
                  onSubmit={recover}
                >
                  <h4 className="font-mono text-sm">Confirm your password</h4>
                  <p className="text-sm leading-relaxed text-foreground">
                    Enter your Luna Connect account password to start pairing again.
                  </p>
                  <div>
                    <Label htmlFor={recoverPasswordId}>Luna Connect password</Label>
                    <Input
                      id={recoverPasswordId}
                      type="password"
                      autoComplete="current-password"
                      value={recoverPassword}
                      onChange={(event) => setRecoverPassword(event.target.value)}
                      required
                      disabled={recovering}
                      autoFocus
                    />
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button type="submit" loading={recovering} disabled={!recoverPassword}>
                      Reconnect
                    </Button>
                    <Button type="button" variant="outline" disabled={recovering} onClick={() => {
                      setRecoverOpen(false);
                      setRecoverPassword("");
                      setError("");
                    }}>
                      Keep disconnected
                    </Button>
                  </div>
                </form>
              ) : null}

              {reopenOpen && canReopenPairing ? (
                <form
                  className="space-y-3 rounded-large-element border border-border bg-muted px-4 py-4"
                  data-testid="luna-reopen-form"
                  onSubmit={reopenPairing}
                >
                  <h4 className="font-mono text-sm">Confirm your password</h4>
                  <p className="flex flex-wrap items-center gap-1 text-sm leading-relaxed text-foreground">
                    <span>Enter your Luna Connect password to pair this Luna again.</span>
                    <InfoHint content="Use this if Luna lost its connection, for example after a restore from backup. It keeps its name and address." />
                  </p>
                  <div>
                    <Label htmlFor={reopenPasswordId}>Luna Connect password</Label>
                    <Input
                      id={reopenPasswordId}
                      type="password"
                      autoComplete="current-password"
                      value={reopenPassword}
                      onChange={(event) => setReopenPassword(event.target.value)}
                      required
                      disabled={reopening}
                      autoFocus
                    />
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button type="submit" loading={reopening} disabled={!reopenPassword}>
                      {needsReconnect ? "Reopen pairing" : "Pair this Luna again"}
                    </Button>
                    <Button type="button" variant="outline" disabled={reopening} onClick={() => {
                      setReopenOpen(false);
                      setReopenPassword("");
                      setError("");
                    }}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : null}

              {addressNotice && !changingAddress && (
                <InlineNotice tone="success">
                  {addressNotice}
                </InlineNotice>
              )}

              {changingAddress && publicHostname && (
                <ChangeAddressForm
                  deviceId={luna.id}
                  hostname={publicHostname}
                  onCancel={() => setChangingAddress(false)}
                  onSaved={async (newHostname) => {
                    await onReload?.();
                    setChangingAddress(false);
                    setAddressNotice(`Address changed to ${newHostname}. Luna moves to it within about 5 minutes.`);
                  }}
                />
              )}
            </div>
          )}

        </CardContent>
      </Card>
    </>
  );
}

export default function LunaPage() {
  const { me, refreshMe } = useAuth();
  const [devices, setDevices] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [pastLunas, setPastLunas] = useState([]);

  // Sequence guard: the 30s poll and per-card reloads overlap with user
  // actions, and a slow earlier response must never overwrite a newer one
  // (a disconnected card coming back, or a just-saved address reverting).
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    return api("/api/v1/account/devices")
      .then((data) => {
        if (seq !== loadSeq.current) return;
        if (!Array.isArray(data?.devices)) {
          throw new Error("Luna Connect could not read this account's Lunas. Try again.");
        }
        setDevices(data.devices);
        setLoadError("");
      })
      .catch((err) => {
        if (seq === loadSeq.current) setLoadError(err.message);
      });
  }, []);

  const loadPast = useCallback(() => {
    return listLunas()
      .then((list) => setPastLunas((list || []).filter((luna) => !luna.linked)))
      .catch(() => {
        /* The main card already explains an unreadable account. */
      });
  }, []);

  useEffect(() => {
    load().finally(() => setLoading(false));
    loadPast();
    const t = setInterval(() => {
      load().catch(() => {});
      loadPast();
    }, 30000);
    return () => clearInterval(t);
  }, [load, loadPast]);

  const entryByDevice = new Map(
    (Array.isArray(me?.lunas) ? me.lunas : [])
      .filter((entry) => entry?.device_id)
      .map((entry) => [entry.device_id, entry]),
  );

  async function handleRemoved(deviceId) {
    loadSeq.current += 1;
    setDevices((current) => current.filter((device) => device.id !== deviceId));
    await refreshMe?.();
    await loadPast();
  }

  function reload() {
    // Keep the current cards mounted while reloading: flipping the whole
    // page to its loading state would unmount every card and lose typed
    // passwords and open confirmations.
    return load();
  }

  // Legacy account-level resume, only while no device card can carry its own banner.
  const legacyResumePath = me?.onboarding_path;
  const legacyResumeStep = me?.onboarding_step;
  const legacySetupPath = legacyResumePath === "diy" ? "/diyonboarding" : "/onboarding";
  const legacyNeedsResume = !loading && devices.length === 0 && legacyResumePath && legacyResumeStep && legacyResumeStep !== "done";

  const hasLunas = devices.length > 0 && !loadError;
  const tokenRows = devices.map((device, index) => ({
    device,
    name: lunaTitle(device, entryByDevice.get(device.id) || null, index + 1),
  }));

  return (
    <Layout>
      <PageHeader title="Lunas">
        {me && !me.email_verified ? (
          <InlineNotice tone="warning" className="mt-4">
            Verify your email address to pair a Luna or use cloud backups.
          </InlineNotice>
        ) : null}
      </PageHeader>

      {legacyNeedsResume && (
        <InlineNotice className="mb-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm leading-relaxed">
              You still have setup to finish.
            </p>
            <Button asChild size="sm">
              <Link to={legacySetupPath}>Resume setup</Link>
            </Button>
          </div>
        </InlineNotice>
      )}

      {loading ? (
        <Card data-testid="luna-device-loading">
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Loading…</p>
            <ProgressBar label="Loading Lunas" />
          </div>
        </Card>
      ) : loadError ? (
        <Card data-testid="luna-device-error">
          <InlineError>
            <div className="space-y-3">
              <p>{loadError}</p>
              <Button type="button" variant="outline" size="sm" onClick={reload}>Try again</Button>
            </div>
          </InlineError>
        </Card>
      ) : devices.length === 0 ? (
        <Card data-testid="luna-device-empty">
          <CardHeader>
            <CardTitle>No Lunas yet</CardTitle>
            <CardDescription>
              Pair a Luna with its device token, or set up one you installed yourself.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-col sm:flex-row gap-2">
              <Button asChild>
                <Link to="/onboarding">Start setup</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/diyonboarding">I installed Luna myself</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        devices.map((device, index) => (
          <DeviceCard
            key={device.id}
            lunaNumber={index + 1}
            device={device}
            entry={entryByDevice.get(device.id) || null}
            me={me}
            onRemoved={handleRemoved}
            onReload={load}
            onRefreshMe={refreshMe}
            onLoadPast={loadPast}
          />
        ))
      )}

      {hasLunas ? <DeviceTokensCard rows={tokenRows} /> : null}

      {hasLunas ? <AddLunaSection /> : null}

      {pastLunas.length > 0 ? <PastLunasCard lunas={pastLunas} /> : null}
    </Layout>
  );
}
