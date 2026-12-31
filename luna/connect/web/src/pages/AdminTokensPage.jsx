import { Fragment, useCallback, useEffect, useState } from "react";
import { AdminLayout } from "../components/AdminLayout.jsx";
import { Badge, DeviceTokenStatusBadge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { PaginationControls } from "../components/ui/pagination.jsx";
import ConfirmDialog from "../components/ui/confirm-dialog.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { PageHeader } from "../components/ui/page-header.jsx";
import DeviceTokenReveal from "../components/DeviceTokenReveal.jsx";
import TokenReveal from "../components/TokenReveal.jsx";
import { ActionTooltipGroup, Tooltip } from "../components/ui/Tooltip.jsx";
import { normalizeDeviceToken } from "../lib/devicePairing.js";
import { adminApi } from "../context/AdminAuthContext.jsx";
import { Ban, ChevronDown, ChevronUp, Search, Trash2, Unplug, X } from "lucide-react";

function downloadTokensFile(tokens) {
  const body = `${tokens.map(normalizeDeviceToken).join("\n")}\n`;
  const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "TOKENS";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function formatWhen(unix) {
  if (!unix) return "Unknown";
  try {
    return new Date(Number(unix) * 1000).toLocaleString();
  } catch {
    return "Unknown";
  }
}

function kindLabel(kind) {
  if (kind === "oss") return "Website";
  if (kind === "official") return "Official";
  if (kind === "diy") return "DIY";
  return kind || "Unknown";
}

function rowLabel(row) {
  return row.device_hostname || row.order_ref || row.device_token_hint || row.id;
}

function DetailField({ label, mono = false, children }) {
  return (
    <div className="min-w-0 space-y-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={mono ? "font-mono text-sm break-all" : "text-sm"}>{children}</dd>
    </div>
  );
}

export default function AdminTokensPage() {
  const [minted, setMinted] = useState("");
  const [orderRef, setOrderRef] = useState("");
  const [bulkOrderRef, setBulkOrderRef] = useState("");
  const [mintError, setMintError] = useState("");
  const [bulkError, setBulkError] = useState("");
  const [rowError, setRowError] = useState("");
  const [bulkCount, setBulkCount] = useState("100");
  const [bulkTokens, setBulkTokens] = useState([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [singleBusy, setSingleBusy] = useState(false);
  const [rows, setRows] = useState([]);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(true);
  const [revokeBusy, setRevokeBusy] = useState("");
  const [purgeBusy, setPurgeBusy] = useState("");
  const [unlinkBusy, setUnlinkBusy] = useState("");
  const [confirm, setConfirm] = useState(null);
  const [expandedRow, setExpandedRow] = useState(null);
  const [filter, setFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [pagination, setPagination] = useState({ total: 0, has_more: false });

  const loadTokens = useCallback(async (overrides = {}) => {
    setListError("");
    setRowError("");
    setListLoading(true);
    const p = overrides.page ?? page;
    const ps = overrides.pageSize ?? pageSize;
    const f = overrides.filter ?? filter;
    const q = overrides.query ?? appliedQuery;
    try {
      const offset = (p - 1) * ps;
      const params = new URLSearchParams();
      params.set("limit", String(ps));
      params.set("offset", String(offset));
      if (f && f !== "all") params.set("status", f);
      if (q) params.set("q", q);

      const data = await adminApi(`/admin/device-tokens?${params.toString()}`);
      setRows(data.tokens || []);
      setPagination(data.pagination || { total: data.tokens?.length || 0, has_more: false });
    } catch (err) {
      setListError(err.message);
    } finally {
      setListLoading(false);
    }
  }, [page, pageSize, filter, appliedQuery]);

  useEffect(() => {
    loadTokens();
  }, [loadTokens]);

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

  const handleFilterChange = (newFilter) => {
    setFilter(newFilter);
    setPage(1);
  };

  const revoke = (row) => setConfirm({ action: "revoke", row });
  const unlink = (row) => setConfirm({ action: "unlink", row });
  const purge = (row) => setConfirm({ action: "purge", row });

  const runConfirmedAction = async () => {
    if (!confirm) return;
    const { action, row } = confirm;
    const setBusy = action === "revoke" ? setRevokeBusy : action === "unlink" ? setUnlinkBusy : setPurgeBusy;
    const path =
      action === "revoke"
        ? `/admin/device-tokens/${encodeURIComponent(row.id)}`
        : `/admin/device-tokens/${encodeURIComponent(row.id)}/${action}`;
    const method = action === "revoke" ? "DELETE" : "POST";
    setBusy(row.id);
    setRowError("");
    try {
      await adminApi(path, { method });
      if (action === "purge" && expandedRow === row.id) setExpandedRow(null);
      setConfirm(null);
      await loadTokens();
    } catch (err) {
      setRowError(err.message);
      setConfirm(null);
    } finally {
      setBusy("");
    }
  };

  const confirmRow = confirm?.row;
  const confirmConfig =
    confirm?.action === "revoke"
      ? {
          title: `Revoke ${rowLabel(confirmRow)}`,
          description: "This token can no longer pair a Luna.",
          confirmLabel: "Revoke token",
          variant: "danger",
        }
      : confirm?.action === "unlink"
        ? {
            title: `Disconnect ${rowLabel(confirmRow)}`,
            description: "Remote access stops. The device token stays valid, so Luna can pair again.",
            confirmLabel: "Disconnect",
            variant: "danger",
          }
        : confirm?.action === "purge"
          ? {
              title: `Purge ${rowLabel(confirmRow)}`,
              description:
                confirmRow?.status === "bound"
                  ? "Remote access stops and the token is deleted. Offsite backups stay in storage."
                  : "The token is deleted and this Luna can no longer be paired.",
              confirmLabel: "Purge token",
              variant: "danger",
            }
          : null;

  const parsedBulkCount = Number.parseInt(bulkCount, 10);
  const bulkTokenCount = Number.isFinite(parsedBulkCount) && parsedBulkCount > 0 ? parsedBulkCount : 0;

  return (
    <AdminLayout>
      <PageHeader
        title="Device tokens"
        description="Each Luna has one device token. Create them here for factory USB sticks, retail boxes, or support."
      />

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Single device token</CardTitle>
          <CardDescription>Every token is saved; find a Luna by its order reference, then show the token with your password.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="max-w-xs">
            <Label htmlFor="order-ref">Order reference (optional)</Label>
            <Input
              id="order-ref"
              value={orderRef}
              onChange={(e) => setOrderRef(e.target.value)}
              autoComplete="off"
            />
          </div>
          <Button
            loading={singleBusy}
            onClick={async () => {
              setMintError("");
              setSingleBusy(true);
              try {
                const data = await adminApi("/admin/device-tokens", {
                  method: "POST",
                  body: JSON.stringify(orderRef.trim() ? { order_ref: orderRef.trim() } : {}),
                  cache: "no-store",
                });
                if (!data.device_token) {
                  throw new Error("Luna Connect did not return a device token. Try again.");
                }
                setMinted(data.device_token);
                await loadTokens();
              } catch (err) {
                setMintError(err.message);
              } finally {
                setSingleBusy(false);
              }
            }}
          >
            Create device token
          </Button>
          {mintError ? <InlineError>{mintError}</InlineError> : null}
          {minted ? <TokenReveal token={minted} /> : null}
        </CardContent>
      </Card>

      <Card className="mb-6" data-testid="bulk-tokens">
        <CardHeader>
          <CardTitle>Bulk factory tokens</CardTitle>
          <CardDescription>
            Create up to 500 for the installer USB; every token stays in the list below.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="max-w-xs">
            <Label htmlFor="bulk-count">How many</Label>
            <Input
              id="bulk-count"
              type="number"
              min={1}
              max={500}
              placeholder="e.g. 100"
              value={bulkCount}
              onChange={(e) => setBulkCount(e.target.value)}
            />
          </div>
          <div className="max-w-xs">
            <Label htmlFor="bulk-order-ref">Order reference (optional)</Label>
            <Input
              id="bulk-order-ref"
              value={bulkOrderRef}
              onChange={(e) => setBulkOrderRef(e.target.value)}
              autoComplete="off"
            />
          </div>
          <div className="flex flex-wrap gap-3">
            <Button
              loading={bulkBusy}
              onClick={async () => {
                setBulkError("");
                setBulkBusy(true);
                try {
                  const n = Number.parseInt(bulkCount, 10);
                  const data = await adminApi("/admin/device-tokens/bulk", {
                    method: "POST",
                    body: JSON.stringify(bulkOrderRef.trim() ? { count: n, order_ref: bulkOrderRef.trim() } : { count: n }),
                    cache: "no-store",
                  });
                  setBulkTokens(data.tokens || []);
                  await loadTokens();
                } catch (err) {
                  setBulkError(err.message);
                } finally {
                  setBulkBusy(false);
                }
              }}
            >
              {bulkTokenCount > 0 ? `Create ${bulkTokenCount} device tokens` : "Create device tokens"}
            </Button>
            <Button
              variant="secondary"
              disabled={bulkTokens.length === 0}
              onClick={() => downloadTokensFile(bulkTokens)}
            >
              Download TOKENS
            </Button>
          </div>
          {bulkError ? <InlineError>{bulkError}</InlineError> : null}
          {bulkTokens.length > 0 && (
            <div className="rounded-large-element border border-border bg-background p-4">
              <p className="font-mono text-sm text-muted-foreground mb-2">
                {bulkTokens.length} device token{bulkTokens.length === 1 ? "" : "s"}
              </p>
              <pre className="font-mono text-sm max-h-64 overflow-auto whitespace-pre-wrap break-all">
                {bulkTokens.join("\n")}
              </pre>
            </div>
          )}
        </CardContent>
      </Card>

      <Card data-testid="device-tokens-table">
        <CardHeader>
          <CardTitle>All device tokens</CardTitle>
          <CardDescription>
            Every Luna on this site. Tokens in use show the customer account and the Luna&apos;s address.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Filter device tokens"
                className="inline-flex flex-wrap items-center gap-1 rounded-pill border border-border p-1"
              >
                {[
                  { id: "all", label: "All" },
                  { id: "unbound", label: "Unused" },
                  { id: "pairing", label: "Pairing" },
                  { id: "bound", label: "In use" },
                  { id: "revoked", label: "Revoked" },
                ].map((f) => (
                  <Button
                    key={f.id}
                    size="sm"
                    variant={filter === f.id ? "default" : "ghost"}
                    aria-pressed={filter === f.id}
                    onClick={() => handleFilterChange(f.id)}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
              <Button size="sm" variant="outline" onClick={() => loadTokens()}>
                Refresh
              </Button>
            </div>

            <form onSubmit={handleSearchSubmit} className="flex w-full max-w-sm items-center gap-2 sm:w-auto" role="search">
              <div className="relative flex-1 sm:w-72">
                <Input
                  type="text"
                  placeholder="Search order reference, hint, email, address…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pr-8"
                  aria-label="Search Lunas"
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
          </div>

          {listLoading ? (
            <p className="text-sm text-muted-foreground">Loading device tokens…</p>
          ) : listError ? (
            <InlineError>{listError}</InlineError>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {appliedQuery ? "No device tokens match your search." : "No device tokens in this filter."}
            </p>
          ) : (
            <>
              {rowError ? <InlineError>{rowError}</InlineError> : null}
              <div className="overflow-x-auto rounded-large-element border border-border">
                <table className="w-full text-sm">
                  <thead className="border-b border-border bg-muted">
                    <tr className="text-left font-mono text-xs text-muted-foreground">
                      <th className="px-4 py-3">Luna</th>
                      <th className="px-4 py-3 whitespace-nowrap">Status</th>
                      <th className="px-4 py-3 text-right">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => {
                      const open = expandedRow === r.id;
                      return (
                        <Fragment key={r.id}>
                          <tr className="border-b border-border align-middle last:border-b-0">
                            <td className="min-w-0 px-4 py-3">
                              <span className="font-mono break-all">{rowLabel(r)}</span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3">
                              <DeviceTokenStatusBadge status={r.status} />
                            </td>
                            <td className="px-4 py-3">
                              <div className="flex flex-wrap items-center justify-end gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  aria-expanded={open}
                                  aria-label={`${open ? "Hide details for" : "Details for"} ${rowLabel(r)}`}
                                  onClick={() => setExpandedRow(open ? null : r.id)}
                                >
                                  {open ? (
                                    <ChevronUp className="h-4 w-4" aria-hidden="true" />
                                  ) : (
                                    <ChevronDown className="h-4 w-4" aria-hidden="true" />
                                  )}
                                  {open ? "Hide details" : "Details"}
                                </Button>
                                <ActionTooltipGroup>
                                  {r.can_revoke && (
                                    <Tooltip content="Revoke">
                                      <Button
                                        size="icon-sm"
                                        variant="ghost"
                                        loading={revokeBusy === r.id}
                                        onClick={() => revoke(r)}
                                        aria-label={`Revoke ${rowLabel(r)}`}
                                      >
                                        <Ban className="h-4 w-4" aria-hidden="true" />
                                      </Button>
                                    </Tooltip>
                                  )}
                                  {r.status === "bound" && (
                                    <Tooltip content="Disconnect">
                                      <Button
                                        size="icon-sm"
                                        variant="ghost"
                                        loading={unlinkBusy === r.id}
                                        onClick={() => unlink(r)}
                                        aria-label={`Disconnect ${rowLabel(r)}`}
                                      >
                                        <Unplug className="h-4 w-4" aria-hidden="true" />
                                      </Button>
                                    </Tooltip>
                                  )}
                                  <Tooltip content="Purge">
                                    <Button
                                      size="icon-sm"
                                      variant="destructive"
                                      loading={purgeBusy === r.id}
                                      onClick={() => purge(r)}
                                      aria-label={`Purge ${rowLabel(r)}`}
                                    >
                                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                                    </Button>
                                  </Tooltip>
                                </ActionTooltipGroup>
                              </div>
                            </td>
                          </tr>
                          {open ? (
                            <tr className="border-b border-border bg-muted last:border-b-0">
                              <td colSpan={3} className="px-4 py-4">
                                <dl
                                  className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
                                  data-testid={`device-token-details-${r.id}`}
                                >
                                  <DetailField label="Order reference" mono={Boolean(r.order_ref)}>
                                    {r.order_ref || <span className="text-muted-foreground">Not set</span>}
                                  </DetailField>
                                  <DetailField label="Account" mono={Boolean(r.account_email)}>
                                    {r.account_email || <span className="text-muted-foreground">Not set</span>}
                                  </DetailField>
                                  <DetailField label="Address" mono={Boolean(r.device_hostname)}>
                                    {r.device_hostname || <span className="text-muted-foreground">Not set</span>}
                                  </DetailField>
                                  <DetailField label="Kind">
                                    <Badge variant="outline">{kindLabel(r.kind)}</Badge>
                                  </DetailField>
                                  <DetailField label="Status">
                                    <DeviceTokenStatusBadge status={r.status} />
                                  </DetailField>
                                  <DetailField label="Created" mono>
                                    {formatWhen(r.created_at)}
                                  </DetailField>
                                  <DetailField label="Device token">
                                    <DeviceTokenReveal
                                      dialog
                                      showLabel={false}
                                      deviceId={r.id}
                                      hint={r.device_token_hint || ""}
                                      canReveal={r.can_reveal !== false}
                                      context={r.order_ref || ""}
                                    />
                                  </DetailField>
                                </dl>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {!listError && (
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
              pageSizeOptions={[25, 50, 100]}
              itemLabel="Lunas"
              loading={listLoading}
            />
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(confirm)}
        title={confirmConfig?.title || "Confirm"}
        description={confirmConfig?.description}
        confirmLabel={confirmConfig?.confirmLabel || "Confirm"}
        variant={confirmConfig?.variant === "danger" ? "danger" : "default"}
        loading={Boolean(revokeBusy || unlinkBusy || purgeBusy)}
        onCancel={() => setConfirm(null)}
        onConfirm={runConfirmedAction}
      />
    </AdminLayout>
  );
}
