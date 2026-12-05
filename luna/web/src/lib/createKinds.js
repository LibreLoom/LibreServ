import { ClipboardList, Database, FilePlus, FileSpreadsheet, FileText, FolderLock, FolderPlus, Mail, PenLine, Presentation, Workflow } from "lucide-react";
import { blankFormDocument, serializeFormDocument } from "./formDocument.js";
import { BLANK_DRAWIO_XML } from "./diagramFile.js";
import { BLANK_EXCALIDRAW_JSON } from "./whiteboardFile.js";
import { blankSqliteBytes } from "./blankSqlite.js";

/**
 * Things people can make from the New menu.
 *
 * @typedef {{
 *   id: string,
 *   label: string,
 *   group: string,
 *   icon: import("react").ElementType,
 *   action: "mkdir" | "create-file",
 *   private?: boolean,
 *   openAfter?: "text" | "viewer",
 *   title: string,
 *   nameLabel: string,
 *   placeholder: string,
 *   confirmLabel: string,
 *   defaultName: string,
 *   defaultExt?: string,
 *   stub?: "docx" | "xlsx" | "pptx",
 *   initialContent?: () => string | Uint8Array<ArrayBuffer>,
 *   initialBytes?: () => Uint8Array,
 * }} CreateKind
 */

/** @type {CreateKind[]} */
export const CREATE_KINDS = [
  {
    id: "folder",
    label: "Folder",
    group: "Organize",
    icon: FolderPlus,
    action: "mkdir",
    title: "New folder",
    nameLabel: "Name for this folder",
    placeholder: "e.g. Holiday photos",
    confirmLabel: "Create folder",
    defaultName: "",
  },
  {
    id: "private-folder",
    label: "Private folder",
    group: "Organize",
    icon: FolderLock,
    action: "mkdir",
    private: true,
    title: "New private folder",
    nameLabel: "Name for this private folder",
    placeholder: "e.g. Taxes",
    confirmLabel: "Create private folder",
    defaultName: "",
  },
  {
    id: "document",
    label: "Document",
    group: "Office",
    icon: FileText,
    action: "create-file",
    openAfter: "viewer",
    title: "New document",
    nameLabel: "Name for this document",
    placeholder: "e.g. Letter.docx",
    confirmLabel: "Create document",
    defaultName: "Document.docx",
    defaultExt: ".docx",
    stub: "docx",
  },
  {
    id: "spreadsheet",
    label: "Spreadsheet",
    group: "Office",
    icon: FileSpreadsheet,
    action: "create-file",
    openAfter: "viewer",
    title: "New spreadsheet",
    nameLabel: "Name for this spreadsheet",
    placeholder: "e.g. Budget.xlsx",
    confirmLabel: "Create spreadsheet",
    defaultName: "Spreadsheet.xlsx",
    defaultExt: ".xlsx",
    stub: "xlsx",
  },
  {
    id: "presentation",
    label: "Presentation",
    group: "Office",
    icon: Presentation,
    action: "create-file",
    openAfter: "viewer",
    title: "New presentation",
    nameLabel: "Name for this presentation",
    placeholder: "e.g. Slides.pptx",
    confirmLabel: "Create presentation",
    defaultName: "Presentation.pptx",
    defaultExt: ".pptx",
    stub: "pptx",
  },
  {
    id: "diagram",
    label: "Diagram",
    group: "Office",
    icon: Workflow,
    action: "create-file",
    openAfter: "viewer",
    title: "New diagram",
    nameLabel: "Name for this diagram",
    placeholder: "e.g. Family tree.drawio",
    confirmLabel: "Create diagram",
    defaultName: "Diagram.drawio",
    defaultExt: ".drawio",
    // A real mxfile from byte zero — draw.io would open an empty file as a
    // blank page anyway, but starting valid keeps other tools sane.
    initialContent: () => BLANK_DRAWIO_XML,
  },
  {
    id: "whiteboard",
    label: "Whiteboard",
    group: "Office",
    icon: PenLine,
    action: "create-file",
    openAfter: "viewer",
    title: "New whiteboard",
    nameLabel: "Name for this whiteboard",
    placeholder: "e.g. Ideas.excalidraw",
    confirmLabel: "Create whiteboard",
    defaultName: "Whiteboard.excalidraw",
    defaultExt: ".excalidraw",
    // A real scene from byte zero — same rule as .drawio/.lunaform.
    initialContent: () => BLANK_EXCALIDRAW_JSON,
  },
  {
    id: "form",
    label: "Form",
    group: "Office",
    icon: ClipboardList,
    action: "create-file",
    openAfter: "viewer",
    title: "New form",
    nameLabel: "Name for this form",
    placeholder: "e.g. Party RSVP.lunaform",
    confirmLabel: "Create form",
    defaultName: "Untitled form.lunaform",
    defaultExt: ".lunaform",
    // Forms carry a real JSON envelope from byte zero — an empty file would
    // just parse to a blank form, but starting valid keeps other tools sane.
    initialContent: () => serializeFormDocument(blankFormDocument("Untitled form")),
  },
  {
    id: "text",
    label: "Text file",
    group: "Files",
    icon: FilePlus,
    action: "create-file",
    openAfter: "text",
    title: "New text file",
    nameLabel: "Name for this text file",
    placeholder: "e.g. Shopping list.md",
    confirmLabel: "Create file",
    defaultName: "note.md",
    defaultExt: ".md",
  },
  {
    id: "database",
    label: "Database",
    group: "Files",
    icon: Database,
    action: "create-file",
    openAfter: "viewer",
    title: "New database",
    nameLabel: "Name for this database",
    placeholder: "e.g. Inventory.sqlite3",
    confirmLabel: "Create database",
    defaultName: "Database.sqlite3",
    defaultExt: ".sqlite3",
    initialBytes: () => blankSqliteBytes(),
  },
  {
    id: "mailbak",
    label: "Email backup",
    group: "Files",
    icon: Mail,
    action: "create-file",
    openAfter: "viewer",
    title: "New email backup",
    nameLabel: "Name for this email backup",
    placeholder: "e.g. Fastmail.lunamailbak",
    confirmLabel: "Create email backup",
    defaultName: "Email backup.lunamailbak",
    defaultExt: ".lunamailbak",
    // Starts empty on purpose: opening a zero-byte file is what builds the
    // database, and the setup wizard is what fills it.
    initialContent: () => new Uint8Array(0),
  },
];

/**
 * Private kinds only appear for a signed-in person (not a link guest);
 * folder-only pickers pass explicit ids.
 *
 * @param {string[] | null | undefined} ids
 * @param {boolean} [includePrivate]
 * @returns {CreateKind[]}
 */
export function createKindsFor(ids, includePrivate = false) {
  if (!ids || ids.length === 0) {
    return includePrivate ? CREATE_KINDS : CREATE_KINDS.filter((kind) => !kind.private);
  }
  const allow = new Set(ids);
  return CREATE_KINDS.filter((kind) => allow.has(kind.id) && (includePrivate || !kind.private));
}

/**
 * @param {CreateKind[]} [kinds]
 * @returns {Array<{ label: string, items: CreateKind[] }>}
 */
export function groupedCreateKinds(kinds = CREATE_KINDS) {
  /** @type {Array<{ label: string, items: CreateKind[] }>} */
  const groups = [];
  /** @type {Map<string, { label: string, items: CreateKind[] }>} */
  const byLabel = new Map();
  for (const kind of kinds) {
    const label = kind.group || "";
    let group = byLabel.get(label);
    if (!group) {
      group = { label, items: [] };
      byLabel.set(label, group);
      groups.push(group);
    }
    group.items.push(kind);
  }
  return groups;
}
