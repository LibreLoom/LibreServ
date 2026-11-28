import { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "./ui/badge.jsx";
import { Card } from "./ui/card.jsx";
import { cn } from "../lib/utils.js";
import { formatSize, formatWhen } from "../lib/cloudTree.js";

/** Expansion lives for this browser tab, one entry per cloud identity. */
const OPEN_KEY_PREFIX = "luna-connect.backup-group.";

function savedOpen(lunaId) {
  try {
    return window.sessionStorage.getItem(`${OPEN_KEY_PREFIX}${lunaId}`);
  } catch {
    return null;
  }
}

function rememberOpen(lunaId, open) {
  try {
    window.sessionStorage.setItem(`${OPEN_KEY_PREFIX}${lunaId}`, open ? "open" : "closed");
  } catch {
    /* Private browsing can block storage. The default still applies. */
  }
}

/** The identity's state, in the badge variants the app already uses. */
function statusOf(luna) {
  if (luna.before_reset) return { label: "Before reset", variant: "warning" };
  if (!luna.linked) return { label: "Unlinked", variant: "outline" };
  return { label: "Current", variant: "success" };
}

/**
 * One cloud backup identity: its name and state on a header, its files inside when open.
 * @param {{ luna: { luna_id: string, name?: string, linked?: boolean, before_reset?: boolean,
 *   size?: number, last_backup_at?: number, unlinked_at?: number }, forceOpen?: boolean,
 *   children: import("react").ReactNode }} props forceOpen: a link to this group opened it.
 */
export function BackupIdentityGroup({ luna, forceOpen = false, children }) {
  const bodyId = useId();
  const current = Boolean(luna.linked) && !luna.before_reset;
  const [open, setOpen] = useState(() => {
    if (forceOpen) return true;
    const saved = savedOpen(luna.luna_id);
    if (saved === "open") return true;
    if (saved === "closed") return false;
    return current;
  });

  // A ?luna= link can arrive without a remount. Forcing open never overwrites
  // the stored choice, so the toggle and a later visit without the link still win.
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);

  const status = statusOf(luna);
  const size = Number(luna.size || 0);
  const lastBackup = Number(luna.last_backup_at || 0);
  // Lunas that link again clear this date on the server; a stale one is never shown.
  const unlinkedAt = Number(luna.unlinked_at || 0);
  const name = luna.name || "Luna";

  function toggle() {
    const next = !open;
    setOpen(next);
    rememberOpen(luna.luna_id, next);
  }

  return (
    <Card
      className="animate-fade-in-up overflow-hidden bg-muted p-0 shadow-none"
      data-testid={`backup-group-${luna.luna_id}`}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={toggle}
        className="flex w-full flex-wrap items-center justify-between gap-3 px-6 py-4 text-left motion-safe:transition-colors hover:bg-border active:scale-[0.99]"
      >
        <span className="min-w-0 space-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-lg break-all">{name}</span>
            <Badge variant={status.variant}>{status.label}</Badge>
          </span>
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="inline-flex items-center gap-1.5">
              <span className="text-muted-foreground">Stored</span>
              <span className="font-mono text-sm">{formatSize(size)}</span>
            </span>
            {lastBackup > 0 ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="text-muted-foreground">Last backup</span>
                <span className="font-mono text-sm">{formatWhen(lastBackup)}</span>
              </span>
            ) : null}
          </span>
        </span>
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
            open && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      {luna.linked === false ? (
        <div className="space-y-2 px-6 pb-4">
          {unlinkedAt > 0 ? (
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="text-muted-foreground">Unlinked</span>
              <span className="font-mono text-sm">{formatWhen(unlinkedAt)}</span>
            </p>
          ) : null}
          <p className="rounded-large-element border border-warning/30 bg-warning/20 px-4 py-3 text-sm leading-relaxed text-foreground">
            These files are from a Luna that is no longer linked to this account. Your cloud copies stay while payment is on.
          </p>
        </div>
      ) : null}
      {open ? (
        <div id={bodyId} className="space-y-3 border-t border-border px-6 py-4">
          {luna.before_reset ? (
            <p className="text-sm leading-relaxed">These backups are from before the last factory reset.</p>
          ) : null}
          {children}
        </div>
      ) : null}
    </Card>
  );
}
