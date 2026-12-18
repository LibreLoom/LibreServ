import { Folder, RefreshCw } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { useFolders } from "../queries.js";
import ListRow from "../ListRow.jsx";

/**
 * The folder column: only the folders picked during setup. The unread count
 * sits at the right; a folder with nothing unread shows no number. The list
 * is not a card of its own, so its rows stand on the page the way the
 * sketch's folder rail does.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   folder?: string,
 *   onPick?: (name: string) => void,
 *   className?: string,
 * }} props
 */
export default function FolderPane({ file, folder = "", onPick, className = "" }) {
  const q = useFolders(file);
  const selected = (q.data || []).filter((folderRow) => folderRow.selected);

  return (
    <div className={cn("flex w-44 shrink-0 flex-col gap-1", className)}>
      {q.isPending ? (
        <div className="flex justify-center py-4">
          <Spinner size="sm" decorative />
        </div>
      ) : q.isError ? (
        <PageNotice variant="error" surface="primary">
          <div className="flex flex-wrap items-center gap-2">
            <span>{apiErrorMessage(q.error, "Couldn't load the folders.")}</span>
            <Button size="sm" variant="outline" surface="primary" onClick={() => q.refetch()}>
              <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
              Retry
            </Button>
          </div>
        </PageNotice>
      ) : (
        selected.map((folderRow) => (
          <ListRow
            key={folderRow.name}
            selected={folderRow.name === folder}
            onClick={() => onPick?.(folderRow.name)}
            leading={<Folder size={ICON_SIZE.sm} aria-hidden="true" />}
            title={folderRow.name}
            meta={folderRow.unread > 0 ? folderRow.unread.toLocaleString() : undefined}
          />
        ))
      )}
      <p className="px-2 pt-2 text-sm">Only the folders you picked in Settings are listed.</p>
    </div>
  );
}
