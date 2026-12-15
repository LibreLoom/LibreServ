import { AlertTriangle, Check, LogIn, Pause, RefreshCw } from "lucide-react";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { formatAgo } from "./format.js";

/**
 * The backup's state as one pill: a missing sign-in, then other trouble, a
 * running sync, a pause, and finally the last good sync. A problem carries its
 * plain explanation in a hint instead of a sentence beside the pill. Not a
 * button: syncing has its own control in Settings and the frame menu.
 *
 * @param {{
 *   status?: {
 *     state?: string,
 *     running?: boolean,
 *     paused?: boolean,
 *     last_sync_at?: number | null,
 *     counts?: { messages?: number },
 *     problem?: { code?: string, message?: string } | null,
 *   } | null,
 * }} props
 */
export default function SyncPill({ status }) {
  if (!status) return null;

  if (status.state === "reconnect") {
    return (
      <Pill variant="warning">
        <LogIn size={ICON_SIZE.xs} aria-hidden="true" />
        Needs sign-in
      </Pill>
    );
  }

  if (status.problem) {
    return (
      <Pill variant="error">
        <AlertTriangle size={ICON_SIZE.xs} aria-hidden="true" />
        Needs attention
        <InfoHint
          content={status.problem.message}
          surface="primary"
          label="What needs attention"
        />
      </Pill>
    );
  }

  if (status.running) {
    return (
      <Pill variant="info">
        {/* Rotate a wrapper, not the <svg>: a transform animation on an SVG
            element is not composited, so it restyles the page every frame. */}
        <span className="m-spin inline-flex shrink-0" aria-hidden="true">
          <RefreshCw size={ICON_SIZE.xs} />
        </span>
        Syncing...
      </Pill>
    );
  }

  if (status.state === "paused" || status.paused) {
    return (
      <Pill variant="muted">
        <Pause size={ICON_SIZE.xs} aria-hidden="true" />
        Paused
      </Pill>
    );
  }

  const ago = formatAgo(status.last_sync_at);
  // formatAgo capitalises a standalone phrase; inside the sentence it is not
  // a sentence start. A date such as `Nov 27` keeps its capital.
  const when = ago === "Just now" ? "just now" : ago === "Yesterday" ? "yesterday" : ago;
  const messages = Number(status.counts?.messages || 0).toLocaleString();
  return (
    <Pill variant="success">
      <Check size={ICON_SIZE.xs} aria-hidden="true" />
      {when ? `Synced ${when}, ${messages} messages` : "Not synced yet"}
    </Pill>
  );
}
