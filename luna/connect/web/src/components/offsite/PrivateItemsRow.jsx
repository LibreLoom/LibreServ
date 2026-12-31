import { Lock } from "lucide-react";
import { BackupRow } from "./BackupRow.jsx";

/**
 * The "Private backups" area. It is always shown and never lists owners: it looks the same for
 * every phrase until one opens something, and then it holds every private backup that phrase opens.
 * @param {{ backups: import("../../lib/offsiteUnlock.js").OffsiteBackup[],
 *   onOpen: (protectionId: string) => void }} props
 */
export function PrivateItemsRow({ backups, onOpen }) {
  const opened = backups.length > 0;
  return (
    <section aria-label="Private backups" className="space-y-3 rounded-large-element border border-dashed border-border p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-pill bg-secondary" aria-hidden="true">
          <Lock className="size-4" />
        </span>
        <div className="space-y-1">
          <h4 className="font-mono text-base">Private backups</h4>
          <p className="text-sm text-muted-foreground">
            {opened ? "Opened with your recovery phrase." : "Only the owner's recovery phrase opens private backups."}
          </p>
        </div>
      </div>
      {backups.map((backup) => (
        <BackupRow key={backup.protectionId} backup={backup} onOpen={onOpen} />
      ))}
    </section>
  );
}
