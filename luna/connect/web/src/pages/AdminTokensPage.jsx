import { useCallback, useEffect, useState } from "react";
import { AdminLayout } from "../components/AdminLayout.jsx";
import { Badge, DeviceTokenStatusBadge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { PaginationControls } from "../components/ui/pagination.jsx";
import DeviceTokenReveal from "../components/DeviceTokenReveal.jsx";
import TokenReveal from "../components/TokenReveal.jsx";
import { ActionTooltipGroup, Tooltip } from "../components/ui/Tooltip.jsx";
import { normalizeDeviceToken } from "../lib/devicePairing.js";
import { adminApi } from "../context/AdminAuthContext.jsx";
import { Ban, Search, Trash2, Unplug, X } from "lucide-react";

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

export default function AdminTokensPage() {
  const [minted, setMinted] = useState("");
  const [orderRef, setOrderRef] = useState("");
  const [bulkOrderRef, setBulkOrderRef] = useState("");
  const [error, setError] = useState("");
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
  const [filter, setFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [pagination, setPagination] = useState({ total: 0, has_more: false });

  const loadTokens = useCallback(async (overrides = {}) => {
    setListError("");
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

      const data = await adminApi(`/admin/device-codes?${params.toString()}`);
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

  const revoke = async (row) => {
    const label = row.order_ref || row.hint || row.id;
    if (!window.confirm(`Revoke the unused Luna ${label}? It can no longer be paired after this.`)) return;
    setRevokeBusy(row.id);
    setError("");
    try {
      await adminApi(`/admin/device-codes/${encodeURIComponent(row.id)}`, { method: "DELETE" });
      await loadTokens();
    } catch (err) {
      setError(err.message);
    } finally {
      setRevokeBusy("");
    }
  };

  const unlink = async (row) => {
    const label = row.device_hostname || row.order_ref || row.hint || row.id;
    if (!window.confirm(`Disconnect ${label} from ${row.account_email || "its account"}? Remote access stops, the device token stays valid, and the Luna can be paired again.`)) return;
    setUnlinkBusy(row.id);
    setError("");
    try {
      await adminApi(`/admin/device-codes/${encodeURIComponent(row.id)}/unlink`, { method: "POST" });
      await loadTokens();
    } catch (err) {
      setError(err.message);
    } finally {
      setUnlinkBusy("");
    }
  };

  const purge = async (row) => {
    const label = row.device_hostname || row.order_ref || row.hint || row.id;
    const bound = row.status === "bound";
    const msg = bound
      ? `Purge ${label}? This disconnects the Luna, stops remote access, and deletes it. Cloud backups stay in storage.`
      : `Purge ${label}? This deletes the device token permanently, and this Luna can no longer be paired.`;
    if (!window.confirm(msg)) return;
    setPurgeBusy(row.id);
    setError("");
    try {
      await adminApi(`/admin/device-codes/${encodeURIComponent(row.id)}/purge`, { method: "POST" });
      await loadTokens();
    } catch (err) {
      setError(err.message);
    } finally {
      setPurgeBusy("");
    }
  };

  return (
    <AdminLayout>
      <h2 className="font-mono text-2xl mb-2">Device tokens</h2>
      <p className="text-muted-foreground mb-8">
        Each Luna has one device token. Create them here for factory USB sticks, retail boxes, or support.
      </p>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Single device token</CardTitle>
          <CardDescription>Create one for a retail box or support. Every new token is saved, so find a Luna by its order reference or hint, then show the token with your password.</CardDescription>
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
              setError("");
              setSingleBusy(true);
              try {
                const data = await adminApi("/admin/device-codes", {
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
                setError(err.message);
              } finally {
                setSingleBusy(false);
              }
            }}
          >
            New token
          </Button>
          {minted ? <TokenReveal token={minted} /> : null}
        </CardContent>
      </Card>

      <Card className="mb-6" data-testid="bulk-tokens">
        <CardHeader>
          <CardTitle>Bulk factory tokens</CardTitle>
          <CardDescription>
            Create up to 500 for the installer USB. Each TOKENS line is one device token; the file is shown once, and every token stays in the list below.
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
                setError("");
                setBulkBusy(true);
                try {
                  const n = Number.parseInt(bulkCount, 10);
                  const data = await adminApi("/admin/device-codes/bulk", {
                    method: "POST",
                    body: JSON.stringify(bulkOrderRef.trim() ? { count: n, order_ref: bulkOrderRef.trim() } : { count: n }),
                    cache: "no-store",
                  });
                  setBulkTokens(data.tokens || []);
                  await loadTokens();
                } catch (err) {
                  setError(err.message);
                } finally {
                  setBulkBusy(false);
                }
              }}
            >
              Create list
            </Button>
            <Button
              variant="secondary"
              disabled={bulkTokens.length === 0}
              onClick={() => downloadTokensFile(bulkTokens)}
            >
              Download TOKENS
            </Button>
          </div>
          {bulkTokens.length > 0 && (
            <div className="rounded-large-element border border-border bg-background p-4">
              <p className="font-mono text-sm text-muted-foreground mb-2">
                {bulkTokens.length} Lunas · file name TOKENS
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
            <div className="flex flex-wrap gap-2">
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
                  variant={filter === f.id ? "default" : "outline"}
                  onClick={() => handleFilterChange(f.id)}
                >
                  {f.label}
                </Button>
              ))}
              <Button size="sm" variant="ghost" onClick={() => loadTokens()}>
                Refresh
              </Button>
            </div>

            <form onSubmit={handleSearchSubmit} className="flex items-center gap-2 max-w-sm w-full sm:w-auto" role="search">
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
            <p className="font-mono text-sm text-muted-foreground animate-pulse">Loading device tokens…</p>
          ) : listError ? (
            <p className="text-sm text-error">{listError}</p>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {appliedQuery ? "No device tokens match your search." : "No device tokens in this filter."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-large-element border border-border">
              <table className="w-full min-w-[60rem] text-sm">
                <thead className="bg-card border-b border-border">
                  <tr className="text-left font-mono text-xs text-muted-foreground">
                    <th className="px-3 py-2">Order reference</th>
                    <th className="px-3 py-2">Device token</th>
                    <th className="px-3 py-2 whitespace-nowrap">Kind</th>
                    <th className="px-3 py-2 whitespace-nowrap">Status</th>
                    <th className="px-3 py-2">Account</th>
                    <th className="px-3 py-2">Address</th>
                    <th className="px-3 py-2 whitespace-nowrap">Created</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className="border-b border-border last:border-0 align-middle">
                      <td className="px-3 py-2">
                        <span className="font-mono break-all">{r.order_ref || "None"}</span>
                      </td>
                      <td className="px-3 py-2">
                        <DeviceTokenReveal
                          deviceId={r.id}
                          hint={r.hint}
                          canReveal={r.can_reveal !== false}
                        />
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <Badge variant="outline">{kindLabel(r.kind)}</Badge>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <DeviceTokenStatusBadge status={r.status} />
                      </td>
                      <td className="px-3 py-2 font-mono break-all max-w-[14rem]">
                        {r.account_email || "None"}
                      </td>
                      <td className="px-3 py-2 font-mono break-all max-w-[14rem]">
                        {r.device_hostname || "None"}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{formatWhen(r.created_at)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                          <ActionTooltipGroup>
                            {r.can_revoke && (
                              <Tooltip content="Revoke">
                                <Button
                                  size="icon-sm"
                                  variant="ghost"
                                  loading={revokeBusy === r.id}
                                  onClick={() => revoke(r)}
                                  aria-label={`Revoke ${r.order_ref || r.hint || r.id}`}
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
                                  aria-label={`Disconnect ${r.device_hostname || r.order_ref || r.hint || r.id}`}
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
                                aria-label={`Purge ${r.device_hostname || r.order_ref || r.hint || r.id}`}
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                              </Button>
                            </Tooltip>
                          </ActionTooltipGroup>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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

      {error && <p className="mt-4 text-sm text-error">{error}</p>}
    </AdminLayout>
  );
}
