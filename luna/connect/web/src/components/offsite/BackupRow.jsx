import { Archive } from "lucide-react";
import { Button } from "../ui/button.jsx";
import { formatWhen } from "../../lib/offsiteTree.js";
import { Chip, RowIcon } from "./Chip.jsx";

/**
 * One backup as its own card: its name, how many versions, when it last ran, and what you can do with it.
 */
/** @param {{ backup: any, onOpen: (id: string) => void, actions?: import("react").ReactNode }} props */
export function BackupRow({ backup, onOpen, actions = null }) {
  const count = backup.versions.length;
  return (
    <div
      className="rounded-large-element border border-border bg-card p-4 text-card-foreground"
      data-testid={`backup-card-${backup.protectionId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <RowIcon icon={Archive} className="bg-secondary" />
          <div className="min-w-0 space-y-2">
            <p className="font-mono text-base break-words">{backup.name}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip className="bg-secondary">{count === 1 ? "1 version" : `${count} versions`}</Chip>
              <Chip className="bg-secondary">Latest {formatWhen(backup.versions[0].createdAt)}</Chip>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="default" size="sm" onClick={() => onOpen(backup.protectionId)}>
            Open
          </Button>
          {actions}
        </div>
      </div>
    </div>
  );
}

