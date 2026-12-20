import { useState } from "react";
import { ChevronLeft, Menu } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useFolders } from "../queries.js";
import { useIsMdUp } from "../useIsMdUp.js";
import ConversationList from "./ConversationList.jsx";
import FolderPane from "./FolderPane.jsx";
import ReadingPane from "./ReadingPane.jsx";

/**
 * The Mail view. On a wide screen it is three panes side by side: folders,
 * the conversation list and the reading pane. On a phone it is a stack:
 * a folder drawer, the list, then the message with a Back control.
 *
 * Cross-view jumps arrive in `params` when the shell opens Mail from another
 * view: a sender filter from People, a message from Attachments or Calendar,
 * a folder from Settings or Storage. They only seed the first render; the
 * person is free to change every one of them afterwards.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   search?: string,
 *   params?: {
 *     folder?: string,
 *     messageId?: number | null,
 *     from?: string,
 *     from_name?: string,
 *     fromName?: string,
 *     year?: string | number | null,
 *   } | null,
 *   onOpenPerson?: (addr: string) => void,
 * }} props
 */
export default function MailView({ file, canWrite = false, search = "", params = null, onOpenPerson }) {
  const isMdUp = useIsMdUp();
  const folders = useFolders(file);
  const [folder, setFolder] = useState(params?.folder || "");
  const [selectedId, setSelectedId] = useState(params?.messageId ?? null);
  const [filters, setFilters] = useState(() => ({
    from: params?.from || "",
    from_name: params?.from_name || params?.fromName || "",
    year: params?.year != null && params.year !== "" ? String(params.year) : "",
    flat: false,
  }));
  const [drawerOpen, setDrawerOpen] = useState(false);
  // The phone list-to-message move is a drill-down from a list, not a
  // multiselector page switch: it fades. The entrance is tied to a page
  // change, not to "have we rendered before": a ref flipped in an effect made
  // any later re-render (a folder arriving, a status poll) start the entrance
  // on the page that was already on screen, so the first list faded in too.
  const reading = selectedId != null;
  const mobilePage = reading ? "reading" : "list";
  const [lastPage, setLastPage] = useState(mobilePage);
  const [enterPage, setEnterPage] = useState(/** @type {string|null} */ (null));
  if (lastPage !== mobilePage) {
    setLastPage(mobilePage);
    setEnterPage(mobilePage);
  }
  const enterClass = enterPage === mobilePage ? "m-page-enter" : "";

  const selectedFolders = (folders.data || []).filter((row) => row.selected);
  const defaultFolder = selectedFolders.find((row) => row.role === "inbox")?.name
    || selectedFolders[0]?.name
    || "";
  const activeFolder = folder || defaultFolder;
  // "Search all mail" means every folder, so a search is not scoped to the
  // folder that happens to be picked in the rail.
  const searching = Boolean(search.trim());
  const listFolder = searching ? "" : activeFolder;
  const listFilters = { ...filters, q: search.trim() };

  /** @param {Record<string, unknown>} patch */
  const mergeFilters = (patch) => setFilters((current) => ({ ...current, ...patch }));

  /** @param {string} name */
  const pickFolder = (name) => {
    setFolder(name);
    setSelectedId(null);
    setDrawerOpen(false);
  };

  // Until the folder list arrives the inbox is unknown, and a list asked for
  // "no folder" would show every folder and then swap to the inbox.
  const listPending = folders.isPending && !folder && !searching;
  const conversationList = listPending ? (
    <div className="flex min-h-[30vh] items-center justify-center">
      <Spinner size="md" decorative />
    </div>
  ) : (
    <ConversationList
      file={file}
      folder={listFolder}
      selectedId={selectedId}
      onSelect={setSelectedId}
      filters={listFilters}
      onFilters={mergeFilters}
      slideBleed={isMdUp ? "0px" : "calc(var(--spacing) * 3)"}
    />
  );

  const readingPane = (
    <ReadingPane
      key={selectedId ?? "none"}
      file={file}
      id={selectedId}
      canWrite={canWrite}
      onOpenPerson={onOpenPerson}
      onFilters={mergeFilters}
    />
  );

  if (!isMdUp) {
    return (
      <div
        key={mobilePage}
        data-slot="mail-page"
        data-page={mobilePage}
        className={`${enterClass} flex min-h-0 flex-1 flex-col`}
      >
        {reading ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div>
              <Button variant="ghost" surface="primary" size="sm" onClick={() => setSelectedId(null)}>
                <ChevronLeft size={ICON_SIZE.md} aria-hidden="true" />
                Back
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">{readingPane}</div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                surface="primary"
                size="icon"
                tooltip="Folders"
                onClick={() => setDrawerOpen(true)}
              >
                <Menu size={ICON_SIZE.lg} aria-hidden="true" />
              </Button>
              <h3 className="min-w-0 flex-1 truncate font-mono text-base">{activeFolder}</h3>
            </div>
            <div className="-mx-3 min-h-0 flex-1 overflow-y-auto px-3">
              {conversationList}
            </div>
            <ModalCard
              open={drawerOpen}
              title="Folders"
              onClose={() => setDrawerOpen(false)}
              overlayClassName={NESTED_OVERLAY_CLASS}
            >
              <Card surface="primary" padding={false}>
                <div className="p-2">
                  <FolderPane
                    file={file}
                    folder={activeFolder}
                    onPick={pickFolder}
                    className="w-full"
                  />
                </div>
              </Card>
            </ModalCard>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 gap-3">
      <div className="shrink-0 overflow-y-auto border-r border-secondary/20 pr-2">
        <FolderPane file={file} folder={activeFolder} onPick={pickFolder} />
      </div>
      <div className="min-w-0 flex-[1.2] overflow-y-auto">
        {conversationList}
      </div>
      <div className="min-w-0 flex-[1.4] overflow-y-auto">{readingPane}</div>
    </div>
  );
}
