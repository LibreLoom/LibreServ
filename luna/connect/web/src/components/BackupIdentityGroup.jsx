import { useEffect, useId, useState } from "react";
import { AlertCircle, ChevronDown, Trash2 } from "lucide-react";
import { Badge } from "./ui/badge.jsx";
import { Button } from "./ui/button.jsx";
import { Card } from "./ui/card.jsx";
import { Input } from "./ui/input.jsx";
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
  // before_reset marks a backup identity that is not the newest one for its
  // device: a factory reset or a restore both start a new identity.
  if (luna.before_reset) return { label: "Earlier setup", variant: "warning" };
  if (!luna.linked) return { label: "Disconnected", variant: "outline" };
  return { label: "Current", variant: "success" };
}

/**
 * One cloud backup identity: its name and state on a header, its files inside when open.
 * @param {{ luna: { luna_id: string, name?: string, linked?: boolean, before_reset?: boolean,
 *   size?: number, last_backup_at?: number, unlinked_at?: number }, forceOpen?: boolean,
 *   onDelete?: (password: string) => Promise<void>, children: import("react").ReactNode }} props
 * forceOpen: a link to this group opened it. onDelete: deletes this identity's backups;
 * only identities that are not current offer it.
 */
export function BackupIdentityGroup({ luna, forceOpen = false, onDelete, children }) {
  const bodyId = useId();
  const passwordId = useId();
  const confirmHeadingId = useId();
  const warningId = useId();
  const current = Boolean(luna.linked) && !luna.before_reset;
  const [open, setOpen] = useState(() => {
    if (forceOpen) return true;
    const saved = savedOpen(luna.luna_id);
    if (saved === "open") return true;
    if (saved === "closed") return false;
    return current;
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [password, setPassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  // The current identity is still receiving backups, so it is never deleted here.
  const canDelete = !current && typeof onDelete === "function";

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
    if (!next) closeDelete();
  }

  function closeDelete() {
    setConfirmDelete(false);
    setPassword("");
    setDeleteError("");
  }

  async function remove(event) {
    event.preventDefault();
    if (!canDelete || !password) return;
    setDeleteError("");
    setDeleting(true);
    try {
      await onDelete(password);
      closeDelete();
    } catch (err) {
      setDeleteError(err.message);
    } finally {
      setDeleting(false);
    }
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
              <span className="text-muted-foreground">Disconnected</span>
              <span className="font-mono text-sm">{formatWhen(unlinkedAt)}</span>
            </p>
          ) : null}
          <p className="rounded-large-element border border-warning/30 bg-warning/20 px-4 py-3 text-sm leading-relaxed text-foreground">
            These files are from {name}, which is no longer linked. {name} copies stay only while payment for {name} is on.
          </p>
        </div>
      ) : null}
      {open ? (
        <div id={bodyId} className="space-y-3 border-t border-border px-6 py-4">
          {luna.before_reset ? (
            <p className="text-sm leading-relaxed">These backups are from an earlier setup of this Luna.</p>
          ) : null}
          {children}
          {canDelete ? (
            <div className="border-t border-border pt-3">
              {confirmDelete ? (
                <form
                  className="space-y-3 rounded-large-element border border-error/30 bg-error/10 px-4 py-4 text-foreground"
                  data-testid="backup-delete-form"
                  aria-labelledby={confirmHeadingId}
                  onSubmit={remove}
                >
                  <h4 id={confirmHeadingId} className="font-mono text-sm">
                    Delete these backups?
                  </h4>
                  <p id={warningId} className="text-sm leading-relaxed">
                    {luna.before_reset
                      ? `This deletes the earlier backups for ${name}, including their share links. The current backups for ${name} stay, and payment for ${name} stays on.`
                      : `This deletes every backup for ${name}, including their share links. It cannot be undone.`}
                  </p>
                  {luna.before_reset ? (
                    <p className="text-sm leading-relaxed">
                      This month is still billed on average storage so far, so the amount does not drop right away.
                    </p>
                  ) : null}
                  <div>
                    <label htmlFor={passwordId} className="mb-1.5 block text-sm">
                      Luna Connect password
                    </label>
                    <Input
                      id={passwordId}
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                      disabled={deleting}
                      autoFocus
                      aria-describedby={warningId}
                    />
                  </div>
                  {deleteError ? (
                    <p className="flex items-start gap-2 text-sm leading-relaxed" role="alert">
                      <AlertCircle className="mt-0.5 size-4 shrink-0 text-error" aria-hidden="true" />
                      <span>{deleteError}</span>
                    </p>
                  ) : null}
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button type="submit" variant="destructive" loading={deleting} disabled={!password}>
                      Delete backups
                    </Button>
                    <Button type="button" variant="outline" disabled={deleting} onClick={closeDelete}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-foreground"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                  Delete these backups
                </Button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
