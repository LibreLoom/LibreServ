import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertCircle, Check, ChevronDown, Copy, ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";

import { api } from "../api.js";
import { Layout } from "../components/Layout.jsx";
import UserDeviceTokenReveal from "../components/UserDeviceTokenReveal.jsx";
import { Badge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { Input } from "../components/ui/input.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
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
      <label htmlFor="luna-address-name" className="block font-mono text-xs text-muted-foreground">
        New address
      </label>
      <ShakeTarget shake={error} loading={busy} className="space-y-2">
        <Input
          id="luna-address-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="kitchen"
          maxLength={32}
          autoFocus
          aria-invalid={error ? "true" : undefined}
          aria-describedby="luna-address-hint"
        />
        <p className="font-mono text-sm break-all">
          {trimmed ? `${trimmed}.${PUBLIC_ZONE}` : `kitchen.${PUBLIC_ZONE}`}
        </p>
      </ShakeTarget>
      <p id="luna-address-hint" className="text-sm leading-relaxed text-muted-foreground">
        Use 3 to 32 letters, numbers, or dashes. The old address stops working at once, and Luna moves to the new one within about 5 minutes.
      </p>
      {error && (
        <div className="rounded-large-element border border-error/30 bg-error/10 px-3 py-3 flex items-start gap-2" role="alert">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-error" aria-hidden="true" />
          <p className="text-sm text-foreground">{error}</p>
        </div>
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
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground"
      data-testid="luna-device-status"
    >
      <span
        className={`inline-flex items-center rounded-pill px-2.5 py-0.5 text-xs font-mono ${
          status === "bound" && online && !needsReconnect
            ? "bg-success/20 border border-success/30 text-success"
            : "bg-accent/20 border border-border text-muted-foreground"
        }`}
      >
        {label}
      </span>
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

function DeviceToolbar({ hostname, action, quietAction, onChangeAddress }) {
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
        <Button variant="outline" size="sm" onClick={onChangeAddress}>
          Change address
        </Button>
      ) : null}
      {action ? (
        <Button
          variant={action.tone === "danger" ? "destructive" : "outline"}
          size="sm"
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      ) : null}
      {quietAction ? (
        <Button variant="ghost" size="sm" onClick={quietAction.onClick}>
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
    <Card className="mt-6 animate-fade-in-up p-0" data-testid="past-lunas">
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
      <p className="px-6 pb-4 text-sm leading-relaxed text-muted-foreground">
        Lunas that are no longer linked to this account. Their cloud backups stay while payment is on.
      </p>
      <div id={bodyId} hidden={!open} className="space-y-3 border-t border-border px-6 py-4">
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
                        <span className="text-muted-foreground">Unlinked</span>
                        <span className="font-mono text-sm">{formatWhen(unlinkedAt)}</span>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
              <Button variant="outline" size="sm" asChild>
                <Link to={`/backups?luna=${encodeURIComponent(luna.luna_id)}`}>View backups</Link>
              </Button>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export default function LunaPage() {
  const { me, refreshMe } = useAuth();
  const [devices, setDevices] = useState([]);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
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
  const [pastLunas, setPastLunas] = useState([]);
  // This page asked for a reopen, and the state of the device on the last load.
  // Together they close the reopen promise when the window ends.
  const reopenRequested = useRef(false);
  const lastState = useRef(null);

  const load = useCallback(() => {
    return api("/api/v1/account/devices")
      .then((data) => {
        if (!Array.isArray(data?.devices)) {
          throw new Error("Luna Connect could not read this account's Lunas. Try again.");
        }
        setDevices(data.devices);
        setLoadError("");
      })
      .catch((err) => setLoadError(err.message));
  }, []);

  // An unlinked identity keeps its backups, so it stays listed here.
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

  const luna = devices[0] || null;
  const state = luna && DEVICE_STATES.has(luna.state) ? luna.state : null;
  const stateUnavailable = Boolean(luna && !state);
  const canDisconnect = state === "bound";
  const pairingID = state === "pairing" && luna?.pairing_id ? String(luna.pairing_id) : "";
  const canCancelPairing = Boolean(pairingID);
  // Bound and linked but no usable credential and no live window: not online,
  // cannot authenticate, waiting for a reopened pairing window.
  const needsReconnect = state === "bound" && luna?.needs_reconnect === true;
  // A reopened window can be refreshed; a first-time pairing cannot.
  const canReopenPairing = state === "bound" || (state === "pairing" && luna?.pairing_reopen === true);
  const paysForBackups = Boolean(me?.has_card || me?.billing_status === "active");
  const publicHostname = state === "bound" ? (luna?.hostname || "") : "";
  const resumePath = me?.onboarding_path;
  const resumeStep = me?.onboarding_step;
  const setupPath = resumePath === "diy" ? "/diyonboarding" : "/onboarding";
  const needsResume = !loading && resumePath && resumeStep && resumeStep !== "done"
    && !publicHostname && state !== "pairing" && state !== "revoked" && !stateUnavailable;

  useEffect(() => {
    if (!canDisconnect) setConfirmDisconnect(false);
    if (!canCancelPairing) setConfirmCancelPairing(false);
    if (state !== "revoked") {
      setRecoverOpen(false);
      setRecoverPassword("");
    }
    if (!canReopenPairing) {
      setReopenOpen(false);
      setReopenPassword("");
    }
  }, [canDisconnect, canCancelPairing, state, canReopenPairing]);

  // The Devices list closes a lapsed reopen back to bound, so the promise must
  // not outlive the window: a Luna that claimed it is online, and one that did
  // not pair again needs a new window.
  useEffect(() => {
    const previous = lastState.current;
    lastState.current = state;
    if (!reopenRequested.current || previous !== "pairing" || state === "pairing") return;
    reopenRequested.current = false;
    setAddressNotice(luna?.online ? "" : "Pairing closed. Pair this Luna again.");
  }, [state, luna]);

  function reload() {
    setLoading(true);
    return load().finally(() => setLoading(false));
  }

  async function disconnect(cancelBilling = false) {
    if (!luna || !canDisconnect) return;
    setError("");
    setDisconnecting(true);
    try {
      await api(`/api/v1/devices/${encodeURIComponent(luna.id)}`, {
        method: "DELETE",
        ...(cancelBilling ? { body: JSON.stringify({ cancel_billing: true }) } : {}),
      });
      setDevices([]);
      setConfirmDisconnect(false);
      setChangingAddress(false);
      setAddressNotice("");
      await refreshMe?.();
      await loadPast();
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
      // A reopened window keeps the account link, name, and address; a
      // first-time one leaves the Luna unpaired.
      await api(`/api/v1/devices/pair/${encodeURIComponent(pairingID)}`, { method: "DELETE" });
      setConfirmCancelPairing(false);
      reopenRequested.current = false;
      await load();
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
      await load();
      await refreshMe?.();
      await loadPast();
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
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setReopening(false);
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

  const description = !luna
    ? "One Luna on this account. Pair it with its device token, then Luna picks up its address when it comes online."
    : needsReconnect
      ? "Luna has not reconnected yet. Pair it again when Luna is ready."
      : state === "pairing"
        ? "Luna is waiting to finish pairing."
        : state === "revoked"
          ? "Reconnect this Luna to use remote access and cloud backup again."
          : state === "bound"
            ? "This Luna is connected to your account."
            : "Luna Connect could not read this Luna's status.";

  const toolbarAction = recoverOpen || confirmDisconnect || confirmCancelPairing || reopenOpen
    ? null
    : canCancelPairing
      ? {
          label: "Cancel pairing",
          tone: "default",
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
            onClick: () => {
              setError("");
              setReopenOpen(false);
              setReopenPassword("");
              setConfirmDisconnect(true);
            },
          }
        : state === "revoked"
          ? {
              label: "Reconnect",
              tone: "default",
              onClick: () => {
                setError("");
                setReopenOpen(false);
                setReopenPassword("");
                setRecoverPassword("");
                setRecoverOpen(true);
              },
            }
          : null;

  const quietAction = canReopenPairing && !reopenOpen && !recoverOpen && !confirmDisconnect && !confirmCancelPairing
    ? {
        label: needsReconnect ? "Reopen pairing" : "Pair this Luna again",
        onClick: () => {
          setError("");
          setAddressNotice("");
          setConfirmDisconnect(false);
          setConfirmCancelPairing(false);
          setRecoverOpen(false);
          setRecoverPassword("");
          setReopenPassword("");
          setReopenOpen(true);
        },
      }
    : null;

  return (
    <Layout>
      <h1 className="font-mono text-3xl mb-2">Devices</h1>
      <p className="text-muted-foreground mb-8">Signed in as {me?.email}.</p>

      {needsResume && (
        <Card className="mb-6 animate-fade-in-up border-accent">
          <CardContent className="pt-6 flex flex-col sm:flex-row gap-3 items-start sm:items-center justify-between">
            <p className="text-sm leading-relaxed">
              You still have setup to finish.
            </p>
            <Button asChild>
              <Link to={setupPath}>Resume setup</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      <Card className="animate-fade-in-up" data-testid="luna-device-card">
        <CardHeader>
          <CardTitle>My Luna</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? (
            <p className="font-mono text-sm text-muted-foreground animate-pulse">Loading…</p>
          ) : loadError ? (
            <div className="rounded-large-element border border-error/30 bg-error/10 px-4 py-4 space-y-3" role="alert">
              <div className="flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-error" aria-hidden="true" />
                <p className="text-sm text-foreground">{loadError}</p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={reload}>Try again</Button>
            </div>
          ) : !luna ? (
            <div className="rounded-large-element border border-dashed border-border px-6 py-10 text-center space-y-3">
              <p className="font-mono text-sm">No Luna paired yet.</p>
              <div className="flex flex-col sm:flex-row gap-2 justify-center">
                <Button asChild>
                  <Link to="/onboarding">Start setup</Link>
                </Button>
                <Button variant="outline" asChild>
                  <Link to="/diyonboarding">I installed Luna myself</Link>
                </Button>
              </div>
            </div>
          ) : stateUnavailable ? (
            <div className="rounded-large-element border border-error/30 bg-error/10 px-4 py-4 space-y-3" role="alert" data-testid="luna-state-unavailable">
              <div className="flex items-start gap-2">
                <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-error" aria-hidden="true" />
                <p className="text-sm text-foreground">Luna Connect could not read this Luna&apos;s status. Refresh and try again.</p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={reload}>Try again</Button>
            </div>
          ) : (
            <div className="space-y-4">
              <DeviceStatusRow online={!needsReconnect && Boolean(luna.online)} status={state} needsReconnect={needsReconnect} />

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
                    {state === "bound" ? (
                      <>
                        {" "}<Link className="underline text-foreground" to={setupPath}>Finish setup</Link>
                      </>
                    ) : null}
                  </p>
                </div>
              )}

              <DeviceToolbar
                hostname={publicHostname}
                action={toolbarAction}
                quietAction={quietAction}
                onChangeAddress={() => {
                  setAddressNotice("");
                  setChangingAddress(true);
                }}
              />

              <UserDeviceTokenReveal
                key={luna.id}
                deviceId={luna.id}
                hint={luna.code_hint || ""}
                canReveal={luna.can_reveal_device_token !== false}
              />

              {addressNotice && !changingAddress && (
                <p className="text-sm leading-relaxed text-foreground" role="status">
                  {addressNotice}
                </p>
              )}

              {changingAddress && publicHostname && (
                <ChangeAddressForm
                  deviceId={luna.id}
                  hostname={publicHostname}
                  onCancel={() => setChangingAddress(false)}
                  onSaved={async (newHostname) => {
                    await load();
                    setChangingAddress(false);
                    setAddressNotice(`Address changed to ${newHostname}. Luna moves to it within about 5 minutes.`);
                  }}
                />
              )}

              {confirmCancelPairing && canCancelPairing && (
                <div
                  className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
                  data-testid="luna-cancel-pairing-confirm"
                >
                  <p className="text-sm leading-relaxed text-foreground">
                    This closes the pairing window. Luna keeps its device token, and you can pair it again later.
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
                  className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
                  data-testid="luna-disconnect-confirm"
                >
                  <p className="text-sm leading-relaxed text-foreground">
                    {paysForBackups
                      ? "Disconnecting keeps your cloud backups and your payment going unless you cancel billing here. Canceling billing charges this month so far and deletes every cloud backup right away."
                      : "This disconnects Luna from your account, and you can pair it again later with its device token."}
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button variant="destructive" loading={disconnecting} onClick={() => disconnect(false)}>
                      {paysForBackups ? "Disconnect and keep backups" : "Disconnect"}
                    </Button>
                    {paysForBackups && (
                      <Button variant="destructive" disabled={disconnecting} onClick={() => disconnect(true)}>
                        Disconnect and cancel billing
                      </Button>
                    )}
                    <Button variant="outline" disabled={disconnecting} onClick={() => setConfirmDisconnect(false)}>
                      Keep this Luna
                    </Button>
                  </div>
                </div>
              )}

              {recoverOpen && state === "revoked" ? (
                <form
                  className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
                  data-testid="luna-recover-form"
                  onSubmit={recover}
                >
                  <p className="text-sm leading-relaxed text-foreground">
                    Enter your Luna Connect account password to start pairing again.
                  </p>
                  <label htmlFor="luna-recover-password" className="block text-sm">
                    Luna Connect password
                  </label>
                  <Input
                    id="luna-recover-password"
                    type="password"
                    autoComplete="current-password"
                    value={recoverPassword}
                    onChange={(event) => setRecoverPassword(event.target.value)}
                    required
                    disabled={recovering}
                    autoFocus
                  />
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
                  className="rounded-large-element bg-muted border border-border px-4 py-4 space-y-3"
                  data-testid="luna-reopen-form"
                  onSubmit={reopenPairing}
                >
                  <p className="text-sm leading-relaxed text-foreground">
                    Use this if Luna lost its connection to Luna Connect, for example after it was restored from a backup. It keeps its name and address, and it must still have its current device token.
                  </p>
                  <p className="text-sm leading-relaxed text-foreground">
                    Enter your Luna Connect account password to pair this Luna again.
                  </p>
                  <label htmlFor="luna-reopen-password" className="block text-sm">
                    Luna Connect password
                  </label>
                  <Input
                    id="luna-reopen-password"
                    type="password"
                    autoComplete="current-password"
                    value={reopenPassword}
                    onChange={(event) => setReopenPassword(event.target.value)}
                    required
                    disabled={reopening}
                    autoFocus
                  />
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
            </div>
          )}

          {error && (
            <div className="rounded-large-element border border-error/30 bg-error/10 px-3 py-3 flex items-start gap-2" role="alert">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-error" aria-hidden="true" />
              <p className="text-sm text-foreground">{error}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {pastLunas.length > 0 ? <PastLunasCard lunas={pastLunas} /> : null}
    </Layout>
  );
}
