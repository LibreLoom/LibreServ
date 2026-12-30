import { useMemo } from "react";
import { Link } from "react-router-dom";
import { FileText, Folder, History } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import useIsMdUp from "../../hooks/useIsMdUp.js";
import {
  formatRecentAgo,
  recentItemHref,
  recentItemLocationLine,
  recentItemName,
} from "../../lib/recentItems.js";

/** The dashboard shows the same 15 most recent items the daemon keeps. */
const MAX_RECENTS = 15;

/** On phones (where Recents stacks above Drives), keep the section to 5 items. */
const MAX_RECENTS_MOBILE = 5;

/** Per-kind glyph, matching the icon the row would carry in Luna's file views. */
const KIND_ICONS = {
  file: FileText,
  folder: Folder,
};

/**
 * Recents: the files and folders the person opened last. Each row is
 * one link that re-opens the item: a kind icon, its name, the location as a
 * pill (drive and containing folder are real names, not prose) and the time as
 * a quiet counter. Items come from the server-backed list the dashboard loads.
 * On narrow screens where Recents stacks above Drives, the list is capped at 5
 * items instead of 15. Renders nothing when there is nothing to resume.
 *
 * The card is a surface-secondary panel and each row is a surface-primary link
 * on it, so the row's text inherits the row surface's own text color and sets
 * none — the same anatomy a "Needs you" row shows.
 *
 * @param {{
 *   items?: Array<import("../../lib/recentItems.js").RecentItem>,
 *   drives?: Array<{ id: string, label?: string }>,
 * }} props
 */
export default function RecentsCard({ items, drives = [] }) {
  const isMdUp = useIsMdUp();

  // Drives are not recents; ignore any row an older server still sends.
  const visible = useMemo(
    () => (Array.isArray(items) ? items.filter(
      (item) => item?.path && (item.kind === "file" || item.kind === "folder"),
    ) : []),
    [items],
  );
  const driveLabels = useMemo(
    () => new Map(drives.map((drive) => [drive.id, drive.label])),
    [drives],
  );
  if (visible.length === 0) return null;

  const limit = isMdUp ? MAX_RECENTS : MAX_RECENTS_MOBILE;

  return (
    <Card icon={History} title="Recents" noHeightAnim={false}>
      <ul className="space-y-3">
        {visible.slice(0, limit).map((item) => {
          const KindIcon = KIND_ICONS[item.kind] || Folder;
          const liveLabel = driveLabels.get(item.driveId);
          const name = recentItemName(item, liveLabel);
          const locationLine = recentItemLocationLine(item, liveLabel);
          return (
            <li key={`${item.kind}:${item.driveId}:${item.path}`}>
              <Link
                to={recentItemHref(item)}
                className="block rounded-large-element surface-primary p-4 no-focus-outline m-state hover:ring-2 hover:ring-accent focus-visible:ring-2 focus-visible:ring-accent"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <KindIcon
                      size={ICON_SIZE.lg}
                      className="mt-0.5 shrink-0"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 space-y-1">
                      <div className="text-base font-mono font-normal leading-tight truncate">
                        {name}
                      </div>
                      {locationLine ? (
                        <div className="flex min-w-0">
                          <InlinePill className="max-w-full truncate">
                            {locationLine}
                          </InlinePill>
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <time
                    className="text-xs font-mono shrink-0"
                    dateTime={new Date(item.at).toISOString()}
                  >
                    {formatRecentAgo(item.at)}
                  </time>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
