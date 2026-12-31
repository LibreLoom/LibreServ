import { useCallback, useEffect, useState } from "react";
import { AdminLayout } from "../components/AdminLayout.jsx";
import { Badge, DeviceTokenStatusBadge, StatusBadge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.jsx";
import { Input } from "../components/ui/input.jsx";
import { PaginationControls } from "../components/ui/pagination.jsx";
import ConfirmDialog from "../components/ui/confirm-dialog.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { PageHeader } from "../components/ui/page-header.jsx";
import { Select } from "../components/ui/select.jsx";
import DeviceTokenReveal from "../components/DeviceTokenReveal.jsx";
import { adminApi } from "../context/AdminAuthContext.jsx";
import { ChevronDown, ChevronUp, ExternalLink, RefreshCw, Search, Shield, Trash2, Users, Wallet, X } from "lucide-react";

function formatWhen(unix, empty = "Unknown") {
  if (!unix) return empty;
  try {
    return new Date(Number(unix) * 1000).toLocaleString();
  } catch {
    return empty;
  }
}

function dollars(cents) {
  return `$${(Number(cents || 0) / 100).toFixed(2)}`;
}

function ValueOrNotSet({ value, className = "" }) {
  if (!value) return <span className="text-muted-foreground">Not set</span>;
  return <span className={className}>{value}</span>;
}

/** Lunas a credit can belong to, from the account detail when it carries entries. */
function creditLunaOptions(detail) {
  const options = [];
  const seen = new Set();
  const add = (entryId, label) => {
    if (!entryId || seen.has(entryId)) return;
    seen.add(entryId);
    options.push({ entry_id: entryId, label: label || "Luna" });
  };
  for (const entry of detail?.lunas || []) {
    add(entry?.entry_id, entry?.name || entry?.hostname || entry?.device_id);
  }
  if (!options.length) {
    for (const device of detail?.devices || []) {
      add(device?.entry_id, device?.device_hostname || device?.subdomain || device?.device_token_hint || device?.id);
    }
  }
  return options;
}

/**
 * CreditSection — offsite backup credit this account has, and the way to add
 * more. A credit is how we make a wrong bill right, so every credit needs a
 * reason. Credit lives in Stripe (credit grants); the list shows what was given.
 */
function CreditSection({ accountId, accountEmail = "", credits, loadError = "", onChanged, lunaOptions = [], primaryEntryId = "", lunaSummaries = [] }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedEntryId, setSelectedEntryId] = useState("");
  const [confirmCredit, setConfirmCredit] = useState(false);
  const balance = credits?.balance_cents || 0;
  const entries = credits?.entries || [];
  // Default to the primary Luna: that is the entry whose balance the summary
  // above shows, so the selector and the balance never silently disagree.
  const effectiveEntryId = lunaOptions.some((option) => option.entry_id === selectedEntryId)
    ? selectedEntryId
    : lunaOptions.some((option) => option.entry_id === primaryEntryId)
      ? primaryEntryId
      : lunaOptions[0]?.entry_id || "";
  const selectedSummary = (lunaSummaries || []).find((entry) => entry?.entry_id === effectiveEntryId);
  const shownBalance = selectedSummary ? selectedSummary.credit_balance_cents || 0 : balance;
  const selectedLabel =
    lunaOptions.find((option) => option.entry_id === effectiveEntryId)?.label || "this Luna";
  const showingPrimaryHistory = !effectiveEntryId || !primaryEntryId || effectiveEntryId === primaryEntryId;
  const centsPreview = Math.round(Number(amount) * 100);

  const submit = async (e) => {
    e.preventDefault();
    setError("");
    const cents = Math.round(Number(amount) * 100);
    if (!Number.isFinite(cents) || cents <= 0) {
      setError("Enter an amount greater than zero.");
      return;
    }
    if (!reason.trim()) {
      setError("Say why this credit is being added.");
      return;
    }
    if (!confirmCredit) {
      setConfirmCredit(true);
      return;
    }
    setBusy(true);
    try {
      const res = await adminApi(`/admin/accounts/${encodeURIComponent(accountId)}/credits`, {
        method: "POST",
        body: JSON.stringify(
          effectiveEntryId
            ? { amount_cents: cents, reason: reason.trim(), entry_id: effectiveEntryId }
            : { amount_cents: cents, reason: reason.trim() },
        ),
      });
      onChanged(res.credits);
      setAmount("");
      setReason("");
      setConfirmCredit(false);
    } catch (err) {
      setError(err.message || "Could not add that credit.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-testid="account-credits" aria-labelledby="account-credits-heading">
      <h3 id="account-credits-heading" className="font-mono text-sm mb-2 flex items-center gap-2">
        <Wallet className="h-4 w-4" /> Credit
      </h3>
      <p className="text-sm text-muted-foreground mb-3">
        Stripe takes credit off this Luna&apos;s offsite backup bills, before tax. Unused credit carries over to the next month.
      </p>
      {loadError && <InlineError className="mb-3">{loadError}</InlineError>}
      <dl className="space-y-2 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">
            {lunaOptions.length ? `Balance for ${selectedLabel}` : "Balance"}
          </dt>
          <dd className="font-mono" data-testid="credit-balance">{dollars(shownBalance)}</dd>
        </div>
      </dl>

      <form onSubmit={submit} className="mt-4 space-y-2">
        {lunaOptions.length > 0 ? (
          <div className="max-w-xs">
            <label htmlFor="credit-luna" className="mb-1 block text-xs text-muted-foreground">Luna</label>
            <Select
              id="credit-luna"
              value={effectiveEntryId}
              onChange={(e) => {
                setSelectedEntryId(e.target.value);
                setConfirmCredit(false);
              }}
              className="h-9 text-sm"
            >
              {lunaOptions.map((option) => (
                <option key={option.entry_id} value={option.entry_id}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-28">
            <label htmlFor="credit-amount" className="block text-xs text-muted-foreground mb-1">Amount (USD)</label>
            <Input
              id="credit-amount"
              inputMode="decimal"
              placeholder="5.00"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setConfirmCredit(false);
              }}
            />
          </div>
          <div className="flex-1 min-w-[12rem]">
            <label htmlFor="credit-reason" className="block text-xs text-muted-foreground mb-1">Reason</label>
            <Input
              id="credit-reason"
              placeholder="Billed twice in October"
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setConfirmCredit(false);
              }}
            />
          </div>
          <Button type="submit" loading={busy}>{confirmCredit ? "Add credit" : "Review credit"}</Button>
        </div>
        {confirmCredit ? (
          <div className="mt-3 rounded-large-element border border-border bg-muted px-4 py-3 space-y-2">
            <p className="text-sm leading-relaxed">
              Add {dollars(centsPreview > 0 ? centsPreview : 0)} in credit to {selectedLabel}
              {accountEmail ? <> on <span className="font-mono">{accountEmail}</span></> : null}
              {reason.trim() ? <> for this reason: {reason.trim()}</> : null}?
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={busy}>
                Add {dollars(centsPreview > 0 ? centsPreview : 0)} credit to {selectedLabel}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmCredit(false)}>
                Keep amount
              </Button>
            </div>
          </div>
        ) : null}
        {error && <InlineError>{error}</InlineError>}
      </form>

      {!showingPrimaryHistory ? (
        <p className="mt-4 text-sm text-muted-foreground">
          Credit history below is for the primary Luna. Select it to see its history.
        </p>
      ) : null}
      {showingPrimaryHistory && entries.length > 0 && (
        <ul className="mt-4 divide-y divide-border rounded-large-element border border-border overflow-hidden">
          {entries.map((entry) => (
            <li key={entry.id} className="flex items-start justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="text-sm break-words">{entry.reason}</p>
                <p className="text-xs text-muted-foreground font-mono">
                  {formatWhen(entry.created_at)} · {entry.category === "paid" ? "Paid by the customer" : "Given by us"}
                  {entry.voided ? " · Cancelled" : ""}
                </p>
              </div>
              <p className="font-mono text-sm shrink-0 text-foreground">+{dollars(entry.amount_cents)}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function kindLabel(kind) {
  if (kind === "oss") return "Website";
  if (kind === "official") return "Official";
  if (kind === "diy") return "DIY";
  return kind || "Unknown";
}

function tunnelStatusLabel(device) {
  if (device.revoked) return { text: "Revoked", variant: "destructive" };
  if (!device.subdomain && !device.device_hostname) {
    return { text: "No address", variant: "outline" };
  }
  if (!device.has_tunnel) {
    return { text: "Connection missing", variant: "warning" };
  }
  if (device.online) {
    return { text: "Online", variant: "success" };
  }
  return { text: "Offline", variant: "outline" };
}

function publicURL(hostname) {
  if (!hostname) return null;
  return `https://${hostname}`;
}

function LinkedLunaRow({ device, onRefresh }) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [subdomain, setSubdomain] = useState(device.subdomain || "");
  const [domainBusy, setDomainBusy] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [actionMsg, setActionMsg] = useState("");

  useEffect(() => {
    setSubdomain(device.subdomain || "");
  }, [device.subdomain, device.id]);

  const loadDetail = async () => {
    setDetailLoading(true);
    setDetailError("");
    try {
      const data = await adminApi(`/admin/devices/${encodeURIComponent(device.id)}`);
      setDetail(data);
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDetailLoading(false);
    }
  };

  const toggleView = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (!detail) {
      await loadDetail();
    }
  };

  const regenerateTunnel = () => setConfirmRegen(true);

  const runRegenerate = async () => {
    setRegenBusy(true);
    setActionMsg("");
    setDetailError("");
    try {
      await adminApi(`/admin/devices/${encodeURIComponent(device.id)}/regenerate-tunnel`, { method: "POST" });
      setActionMsg("Luna picks up the new connection within about 5 minutes.");
      setDetail(null);
      if (expanded) await loadDetail();
      onRefresh();
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setRegenBusy(false);
      setConfirmRegen(false);
    }
  };

  const saveAddress = async () => {
    const trimmed = subdomain.trim();
    if (!trimmed) {
      setDetailError("Type the part before the dot in the address (the subdomain).");
      return;
    }
    setDomainBusy(true);
    setActionMsg("");
    setDetailError("");
    try {
      const data = await adminApi(`/admin/devices/${encodeURIComponent(device.id)}/domain`, {
        method: "POST",
        body: JSON.stringify({ subdomain: trimmed }),
      });
      setActionMsg(`Address updated to ${data.hostname || trimmed}.`);
      setDetail(null);
      if (expanded) await loadDetail();
      onRefresh();
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDomainBusy(false);
    }
  };

  const tunnel = tunnelStatusLabel(device);
  const url = publicURL(device.device_hostname);

  return (
    <li className="rounded-large-element border border-border px-3 py-3 text-sm space-y-3" data-testid={`luna-row-${device.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-sm break-all inline-flex items-center gap-1 hover:underline"
            >
              {device.device_hostname}
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            </a>
          ) : (
            <span className="font-mono truncate">{device.device_token_hint || device.id}</span>
          )}
          <p className="text-xs text-muted-foreground mt-1">
            {kindLabel(device.kind)}
            {device.last_seen_at ? ` · last seen ${formatWhen(device.last_seen_at)}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Badge variant={tunnel.variant}>{tunnel.text}</Badge>
          <Badge variant={device.has_card ? "success" : "outline"}>
            {device.has_card ? "Payment on" : "No payment card"}
          </Badge>
          <DeviceTokenStatusBadge status={device.status} />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={toggleView}>
          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          {expanded ? "Hide details" : "Details"}
        </Button>
        {device.subdomain && (
          <Button variant="outline" size="sm" loading={regenBusy} onClick={regenerateTunnel}>
            <RefreshCw className="h-4 w-4" />
            Regenerate connection
          </Button>
        )}
      </div>

      {expanded && (
        <div className="rounded-large-element border border-border bg-muted/30 p-3 space-y-3" data-testid={`luna-detail-${device.id}`}>
          {detailLoading ? (
            <p className="text-sm text-muted-foreground">Loading Luna details…</p>
          ) : detail ? (
            <>
              <dl className="space-y-1 text-xs">
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Luna ID</dt>
                  <dd className="font-mono break-all text-right">{detail.id}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Connection ID</dt>
                  <dd className="text-right">
                    <ValueOrNotSet value={detail.tunnel_id} className="font-mono break-all" />
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Account</dt>
                  <dd className="text-right">
                    <ValueOrNotSet value={detail.account_email} className="font-mono break-all" />
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Created</dt>
                  <dd className="font-mono">{formatWhen(detail.created_at)}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Last seen</dt>
                  <dd className="font-mono">{formatWhen(detail.last_seen_at, "Never")}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Order reference</dt>
                  <dd className="text-right">
                    <ValueOrNotSet value={detail.order_ref || device.order_ref} className="font-mono break-all" />
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Status</dt>
                  <dd>{detail.online ? "Online now" : "Not online recently"}</dd>
                </div>
              </dl>
              <section className="space-y-1" aria-label="Device token">
                <h4 className="text-xs text-muted-foreground">Device token</h4>
                <DeviceTokenReveal
                  dialog
                  deviceId={device.id}
                  hint={detail.device_token_hint || device.device_token_hint}
                  canReveal={(detail.can_reveal ?? device.can_reveal) !== false}
                  context={detail.order_ref || device.order_ref || ""}
                />
              </section>
            </>
          ) : null}
          {detailError && <InlineError className="text-xs">{detailError}</InlineError>}

          <div className="space-y-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Luna moves to the new address within about 5 minutes.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={subdomain}
                onChange={(e) => setSubdomain(e.target.value)}
                placeholder="myluna"
                className="max-w-[200px]"
                aria-label="Subdomain"
              />
              <span className="text-xs text-muted-foreground font-mono">.luna.servers.libreloom.org</span>
              <Button variant="secondary" size="sm" loading={domainBusy} onClick={saveAddress}>
                Save address
              </Button>
            </div>
          </div>
        </div>
      )}

      {actionMsg && <p className="text-xs text-muted-foreground">{actionMsg}</p>}
      {!expanded && detailError && <InlineError className="text-xs">{detailError}</InlineError>}

      <ConfirmDialog
        open={confirmRegen}
        title="Create new connection"
        description="Remote access stops until Luna picks it up, within about 5 minutes."
        confirmLabel="Create connection"
        loading={regenBusy}
        onCancel={() => setConfirmRegen(false)}
        onConfirm={runRegenerate}
      />
    </li>
  );
}

export default function AdminAccountsPage() {
  const [accounts, setAccounts] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [pagination, setPagination] = useState({ total: 0, has_more: false });

  const loadAccounts = useCallback(async (overrides = {}) => {
    setError("");
    setLoading(true);
    const p = overrides.page ?? page;
    const ps = overrides.pageSize ?? pageSize;
    const q = overrides.query ?? appliedQuery;
    try {
      const offset = (p - 1) * ps;
      const params = new URLSearchParams();
      params.set("limit", String(ps));
      params.set("offset", String(offset));
      if (q) params.set("q", q);

      const data = await adminApi(`/admin/accounts?${params.toString()}`);
      setAccounts(data.accounts || []);
      setPagination(data.pagination || { total: data.accounts?.length || 0, has_more: false });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, appliedQuery]);

  const loadDetail = useCallback(() => {
    if (!selectedId) return;
    setDetailLoading(true);
    setDetailError("");
    adminApi(`/admin/accounts/${encodeURIComponent(selectedId)}`)
      .then(setDetail)
      .catch((err) => setDetailError(err.message))
      .finally(() => setDetailLoading(false));
  }, [selectedId]);

  useEffect(() => {
    loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    loadDetail();
  }, [selectedId, loadDetail]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    const trimmed = searchQuery.trim();
    setAppliedQuery(trimmed);
    setPage(1);
  };

  const handleClearSearch = () => {
    setSearchQuery("");
    setAppliedQuery("");
    setPage(1);
  };

  const deleteAccount = () => setConfirmDelete(true);

  const runDeleteAccount = async () => {
    if (!selectedId || !detail) return;
    setDeleteBusy(true);
    setDetailError("");
    try {
      await adminApi(`/admin/accounts/${encodeURIComponent(selectedId)}`, { method: "DELETE" });
      setSelectedId(null);
      setDetail(null);
      loadAccounts();
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDeleteBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <AdminLayout>
      <PageHeader
        title="Accounts"
        description="Customer Luna Connect accounts. Open an account to see its linked Lunas, their addresses, and their secure connections."
      />

      <div className="grid items-start gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Users className="h-4 w-4" /> Customers
            </CardTitle>
            <CardDescription>
              {pagination.total > 0
                ? `${pagination.total} customer account${pagination.total === 1 ? "" : "s"}`
                : "Customer accounts"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleSearchSubmit} className="flex items-center gap-2" role="search">
              <div className="relative flex-1">
                <Input
                  type="text"
                  placeholder="Search email, id, address…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pr-8"
                  aria-label="Search accounts"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label="Clear search"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <Button type="submit" size="sm" variant="secondary">
                <Search className="h-3.5 w-3.5 mr-1" aria-hidden="true" />
                Search
              </Button>
            </form>

            {loading ? (
              <p className="text-sm text-muted-foreground">Loading accounts…</p>
            ) : error ? (
              <InlineError>{error}</InlineError>
            ) : accounts.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {appliedQuery ? "No customer accounts match your search." : "No customer accounts yet."}
              </p>
            ) : (
              <ul className="space-y-2">
                {accounts.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(a.id)}
                      className={`w-full rounded-large-element border px-4 py-3 text-left transition-colors hover:bg-muted ${
                        selectedId === a.id ? "border-transparent ring-2 ring-ring" : "border-border"
                      }`}
                    >
                      <p className="font-mono text-sm break-all">{a.email}</p>
                      <p className="text-xs text-muted-foreground mt-1">
                        {a.device_count} Luna{a.device_count === 1 ? "" : "s"} · created {formatWhen(a.created_at)}
                      </p>
                      <div className="flex flex-wrap gap-2 mt-2">
                        {a.email_verified ? (
                          <Badge variant="success">Email verified</Badge>
                        ) : (
                          <Badge variant="warning">Email not verified</Badge>
                        )}
                        <Badge variant={a.has_card ? "success" : "outline"}>
                          {a.has_card ? "Card on file" : "No card"}
                        </Badge>
                        <StatusBadge status={a.billing_status || "none"} />
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {!error && (
              <PaginationControls
                page={page}
                pageSize={pageSize}
                total={pagination.total}
                hasMore={pagination.has_more}
                onPageChange={setPage}
                onPageSizeChange={(newSize) => {
                  setPageSize(newSize);
                  setPage(1);
                }}
                pageSizeOptions={[10, 25, 50]}
                itemLabel="accounts"
                loading={loading}
              />
            )}
          </CardContent>
        </Card>

        {selectedId && (
          <Card className="animate-fade-in" data-testid="account-detail">
            <CardHeader>
              <CardTitle>Account details</CardTitle>
              <CardDescription className="font-mono break-all">{detail?.email || selectedId}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {detailLoading ? (
                <p className="text-sm text-muted-foreground">Loading account…</p>
              ) : detailError && !detail ? (
                <InlineError>{detailError}</InlineError>
              ) : detail ? (
                <>
                  <dl className="space-y-2 text-sm">
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Account ID</dt>
                      <dd className="font-mono break-all text-right">{detail.id}</dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Created</dt>
                      <dd className="font-mono">{formatWhen(detail.created_at)}</dd>
                    </div>
                  </dl>

                  <section>
                    <h3 className="font-mono text-sm mb-2 flex items-center gap-2">
                      <Shield className="h-4 w-4" /> Linked Lunas
                    </h3>
                    {(detail.devices || []).length === 0 ? (
                      <p className="text-sm text-muted-foreground">No Lunas linked yet.</p>
                    ) : (
                      <ul className="space-y-3">
                        {detail.devices.map((d) => (
                          <LinkedLunaRow key={d.id} device={d} onRefresh={loadDetail} />
                        ))}
                      </ul>
                    )}
                  </section>


                  <CreditSection
                    accountId={detail.id}
                    accountEmail={detail.email || ""}
                    credits={detail.credits}
                    loadError={detail.credits_error || ""}
                    lunaOptions={creditLunaOptions(detail)}
                    primaryEntryId={detail.primary_entry_id || ""}
                    lunaSummaries={detail.lunas || []}
                    onChanged={() => loadDetail()}
                  />

                  <section className="rounded-large-element border border-error/30 bg-error/10 p-4">
                    <h3 className="mb-2 flex items-center gap-2 font-mono text-sm text-foreground">
                      <Trash2 className="h-4 w-4 text-error" aria-hidden="true" /> Delete account
                    </h3>
                    <p className="mb-3 text-sm text-muted-foreground">
                      This removes the account and its offsite backups.
                    </p>
                    <Button variant="destructive" loading={deleteBusy} onClick={deleteAccount}>
                      Delete account
                    </Button>
                  </section>

                  <ConfirmDialog
                    open={confirmDelete}
                    title="Delete account"
                    description="Every offsite backup is deleted, and Stripe charges the month so far. Device tokens stay valid."
                    confirmLabel="Delete account"
                    variant="danger"
                    loading={deleteBusy}
                    onCancel={() => setConfirmDelete(false)}
                    onConfirm={runDeleteAccount}
                  />
                </>
              ) : null}
              {detailError && detail && <InlineError>{detailError}</InlineError>}
            </CardContent>
          </Card>
        )}
      </div>
    </AdminLayout>
  );
}
