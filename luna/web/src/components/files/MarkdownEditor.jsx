import { memo, useCallback, useContext, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { QueryClientContext } from "@tanstack/react-query";
import {
  Bold,
  Code,
  Heading,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListChecks,
  Minus,
  Paperclip,
  Quote,
  SquareCode,
  Strikethrough,
  Table,
} from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import MarkdownPreview from "./MarkdownPreview.jsx";
import FilePickerModal from "./FilePickerModal.jsx";
import { ActionTooltipGroup, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useFileEditor, runMarkdownAction } from "./useFileEditor.js";
import { insertMarkdownTable, runActiveTableAction } from "./markdownTables.js";
import { fileListKey, useFileSource } from "../../lib/fileSource.jsx";
import { IMAGE_ACCEPT } from "../../lib/fileAccept.js";
import { pickedAsFile } from "../../lib/pickedFile.js";
import { joinPath, parentPath, pathBasename } from "../../lib/paths.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";

/**
 * Toolbar actions — each inserts or toggles Markdown syntax at the cursor.
 * Labels are plain language; tooltips repeat the label.
 */
const TOOLBAR_ACTIONS = [
  { action: "bold", icon: Bold, label: "Bold", keys: "Ctrl+B" },
  { action: "italic", icon: Italic, label: "Italic", keys: "Ctrl+I" },
  { action: "strikethrough", icon: Strikethrough, label: "Strikethrough" },
  { action: "link", icon: Link2, label: "Link", keys: "Ctrl+K" },
  { action: "image", icon: ImagePlus, label: "Insert image" },
  { action: "file", icon: Paperclip, label: "Link a file" },
  { action: "heading", icon: Heading, label: "Heading" },
  { action: "list", icon: List, label: "List" },
  { action: "task", icon: ListChecks, label: "Checklist" },
  { action: "quote", icon: Quote, label: "Quote" },
  { action: "code", icon: Code, label: "Code" },
  { action: "codeblock", icon: SquareCode, label: "Code block" },
  { action: "table", icon: Table, label: "Table" },
  { action: "hr", icon: Minus, label: "Divider" },
];

const HEADING_OPTIONS = Array.from({ length: 6 }, (_, i) => ({
  value: `heading${i + 1}`,
  label: `Heading ${i + 1} (H${i + 1})`,
}));

/** @param {string} name */
function markdownDestination(name) {
  const value = String(name || "").replace(/>/g, "\\>");
  return /[\s()]/.test(value) ? `<${value}>` : value;
}

/** @param {string} name */
function markdownLabel(name) {
  return String(name || "").replace(/[\\[\]]/g, "\\$&");
}

/** @param {string} name */
function withoutExtension(name) {
  return pathBasename(name).replace(/\.[^.]+$/, "") || "image";
}

/** @param {import("@codemirror/view").EditorView} view @param {string} block */
function insertMarkdownBlock(view, block) {
  const selection = view.state.selection.main;
  const lineStart = view.state.doc.lineAt(selection.from).from;
  const prefix = selection.from === lineStart ? "" : "\n";
  const insert = `${prefix}${block}\n`;
  view.dispatch({
    changes: { from: selection.from, to: selection.to, insert },
    selection: { anchor: selection.from + insert.length },
    userEvent: "input.toolbar",
  });
  view.focus();
}

/**
 * First-class Markdown editing surface for .md/.markdown drive files,
 * bound to the shared `Y.Text` owned by TextFileEditor's collab session.
 *
 * `mode` is controlled by the header's segmented control:
 *   - "write"  — live preview: real typography as you type, syntax marks
 *                surface only where the cursor sits (the default)
 *   - "source" — raw Markdown with syntax highlighting
 *   - "read"   — rendered document, no cursor (react-markdown, sanitized)
 *
 * @param {{
 *   sync: import("./collabDocSync.js").CollabDocSync,
 *   driveId: string,
 *   path: string,
 *   name: string,
 *   canWrite?: boolean,
 *   mode?: "write" | "source" | "read",
 *   fill?: boolean,
 *   onStats?: (stats: { line: number, col: number, words: number }) => void,
 * }} props
 */
function MarkdownEditor({
  sync,
  driveId,
  path,
  name,
  canWrite = true,
  mode = "write",
  fill = false,
  onStats,
}) {
  // Read mode renders the live shared document — subscribe so remote edits
  // repaint the preview too. Entering the mode refreshes the snapshot via a
  // render-phase adjust (no setState inside the effect body).
  const [readText, setReadText] = useState(() => sync.serialize());
  const [prevMode, setPrevMode] = useState(mode);
  if (prevMode !== mode) {
    setPrevMode(mode);
    if (mode === "read") setReadText(sync.serialize());
  }
  const readFrameRef = useRef(/** @type {number | null} */ (null));
  useEffect(() => {
    if (mode !== "read") return undefined;
    // Coalesce bursts of remote edits into one preview render per frame.
    const onUpdate = () => {
      if (readFrameRef.current != null) return;
      readFrameRef.current = requestAnimationFrame(() => {
        readFrameRef.current = null;
        setReadText(sync.serialize());
      });
    };
    sync.ydoc.on("update", onUpdate);
    return () => {
      sync.ydoc.off("update", onUpdate);
      if (readFrameRef.current != null) {
        cancelAnimationFrame(readFrameRef.current);
        readFrameRef.current = null;
      }
    };
  }, [sync, mode]);

  // Stable identity — the hook's mode-flip effect depends on it.
  const source = useFileSource();
  // Optional so the editor still mounts in places without the app shell's
  // query provider (editor contract tests, embeds).
  const queryClient = useContext(QueryClientContext);
  const [picking, setPicking] = useState(/** @type {"image" | "file" | null} */ (null));
  const resolveAssetSrc = useCallback(
    (/** @type {string} */ src) => {
      const raw = String(src || "").trim();
      if (!raw) return null;
      if (/^(https?:|data:|blob:|mailto:|#)/i.test(raw)) return raw;
      const folder = parentPath(path) ?? "";
      return source.contentHref(driveId, joinPath(folder, raw));
    },
    [source, driveId, path],
  );

  const { attachHost, viewRef } = useFileEditor({
    ytext: sync.ytext,
    awareness: sync.awareness,
    canWrite: canWrite && mode !== "read",
    markdown: true,
    livePreview: mode !== "source",
    ariaLabel: `Contents of ${name}`,
    onStats,
    resolveImage: resolveAssetSrc,
  });

  /** Put the chosen file beside the note and return its file name. */
  async function fileBesideNote(picked) {
    const folder = parentPath(path) ?? "";
    if (
      picked.source === "luna"
      && picked.driveId === driveId
      && (parentPath(picked.path) ?? "") === folder
    ) {
      return pathBasename(picked.path);
    }
    const file = await pickedAsFile(picked, source);
    const uploadName = file.name || picked.name || "file";
    const entry = await source.uploadFile(driveId, file, folder, uploadName, {
      onConflict: "keep_both",
    });
    if (queryClient) {
      await queryClient.invalidateQueries({ queryKey: fileListKey(source, driveId, folder) });
    }
    return typeof entry?.name === "string" && entry.name ? entry.name : uploadName;
  }

  /** @param {string} action */
  function applyAction(action) {
    const view = viewRef.current;
    if (!view || !canWrite) return;
    if (action === "image" || action === "file") {
      setPicking(action);
      return;
    }
    // Like Nextcloud: the Table button drops in a 3×3 table right away and
    // puts the caret in its first heading cell. Inside a cell it does
    // nothing — tables don't nest.
    if (action === "table") {
      if (runActiveTableAction(view, action)) return;
      insertMarkdownTable(view);
      view.focus();
      return;
    }
    runMarkdownAction(view, action);
  }

  const showToolbar = canWrite && mode !== "read";
  const folder = parentPath(path) ?? "";

  return (
    <div className={cn("min-h-0 flex-col", fill ? "flex h-full" : "flex")}>
      {showToolbar && (
        <ActionTooltipGroup className="mb-2">
          <div
            className="flex flex-wrap items-center gap-0.5"
            role="toolbar"
            aria-label="Formatting"
            data-slot="markdown-toolbar"
          >
            {TOOLBAR_ACTIONS.map(({ action, icon: Icon, label, keys }) =>
              action === "heading" ? (
                <div key={action} onMouseDown={(e) => e.preventDefault()}>
                  <Tooltip content={label}>
                    <Dropdown
                      options={HEADING_OPTIONS}
                      value=""
                      icon={Icon}
                      aria-label="Heading level"
                      bg="primary"
                      ghost
                      onChange={(headingAction) => {
                        queueMicrotask(() => applyAction(headingAction));
                      }}
                    />
                  </Tooltip>
                </div>
              ) : (
                <Tooltip key={action} content={keys ? `${label} (${keys})` : label}>
                  <Button
                    variant="ghost"
                    surface="primary"
                    size="iconSm"
                    aria-label={label}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyAction(action)}
                  >
                    <Icon size={ICON_SIZE.md} aria-hidden="true" />
                  </Button>
                </Tooltip>
              ),
            )}
          </div>
        </ActionTooltipGroup>
      )}
      <div className={cn("min-h-0", fill && "flex flex-1 flex-col")}>
        {mode === "read" ? (
          <MarkdownPreview
            text={readText}
            name={name}
            className={cn(
              "rounded-large-element",
              fill ? "h-full" : "max-h-[65vh] min-h-[50vh]",
            )}
            resolveHref={resolveAssetSrc}
            emptyHint={canWrite ? "This file is empty. Switch to Write to start typing." : "This file is empty."}
          />
        ) : (
          <div
            ref={attachHost}
            data-slot="markdown-editor-surface"
            className={cn(
              "h-full min-h-0 overflow-hidden",
              !fill && "min-h-[50vh]",
            )}
          />
        )}
      </div>
      {picking ? (
        <FilePickerModal
          driveId={driveId}
          initialPath={folder}
          title={picking === "image" ? "Insert image" : "Link a file"}
          accept={picking === "image" ? IMAGE_ACCEPT : undefined}
          invalidMessage={picking === "image"
            ? "Pick a PNG, JPG, GIF, WebP, or SVG picture."
            : undefined}
          note={picking === "image"
            ? "Luna keeps this picture beside the note and inserts it."
            : "Luna keeps this file beside the note so the link keeps working."}
          confirmLabel={picking === "image" ? "Insert image" : "Insert link"}
          onPick={async (picked) => {
            const view = viewRef.current;
            if (!view) throw new Error("The note isn't open anymore. Reopen it and try again.");
            const relative = await fileBesideNote(picked);
            const destination = markdownDestination(relative);
            insertMarkdownBlock(
              view,
              picking === "image"
                ? `![${markdownLabel(withoutExtension(relative))}](${destination})`
                : `[${markdownLabel(pathBasename(relative))}](${destination})`,
            );
          }}
          onClose={() => {
            setPicking(null);
            queueMicrotask(() => viewRef.current?.focus());
          }}
        />
      ) : null}
    </div>
  );
}

MarkdownEditor.propTypes = {
  sync: PropTypes.object.isRequired,
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  name: PropTypes.string.isRequired,
  canWrite: PropTypes.bool,
  mode: PropTypes.oneOf(["write", "source", "read"]),
  fill: PropTypes.bool,
  onStats: PropTypes.func,
};

export default memo(MarkdownEditor);
