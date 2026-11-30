/**
 * Luna Forms item type registry. Each type maps to a builder editor
 * (FormBuilder's item card), a responder screen (FormResponder), and a
 * summary renderer (FormResponses). Adding a type is additive: a new entry
 * here plus an input branch in the responder — the `.lunaform` envelope
 * doesn't change.
 *
 * Every type has a `kind`:
 * - `input`: the respondent gives an answer, stored under the item's id.
 * - `layout`: shown to the respondent, takes no answer (text, headings, media).
 * - `section`: starts a new page and carries the routing that follows it.
 */
import {
  AlignLeft,
  ArrowUpDown,
  Barcode,
  CalendarDays,
  CalendarRange,
  CheckSquare,
  Files,
  FileSignature,
  FingerprintPattern,
  Grid3x3,
  TextQuote,
  CircleDot,
  Clock,
  CreditCard,
  FileCheck,
  FileText,
  Gauge,
  Globe,
  Hash,
  Heading,
  HelpCircle,
  Image as ImageIcon,
  KeyRound,
  ListOrdered,
  Mail,
  Minus,
  Paperclip,
  Phone,
  Rows3,
  SlidersHorizontal,
  Star,
  Type,
  ToggleLeft,
  ToggleRight,
  Video,
} from "lucide-react";
import { computeFlow } from "../../../lib/formFlow.js";

/**
 * @typedef {"input" | "layout" | "section"} QuestionKind
 */

/**
 * @typedef {{
 *   kind: QuestionKind,
 *   label: string,
 *   icon: import("react").ElementType,
 *   hint: string,
 *   options?: boolean,
 *   multi?: boolean,
 *   fixedOptions?: string[],
 *   noOther?: boolean,
 *   generated?: boolean,
 *   summary: "bars" | "list" | "number" | "rating" | "matrix" | "ranking",
 * }} QuestionType
 */

/**
 * Per-type settings on a question. `options` is the editor's list — `null`
 * clears it when the type stops taking options. `optionIds` only exists while
 * the builder reads the doc (never serialized). `routes` maps an answer to the
 * id of the section it jumps to. `url` is the link or media address a layout
 * block shows.
 *
 * @typedef {{
 *   options?: string[] | null,
 *   optionIds?: string[],
 *   allowOther?: boolean,
 *   min?: number | null,
 *   max?: number | null,
 *   step?: number,
 *   minLabel?: string,
 *   maxLabel?: string,
 *   placeholder?: string,
 *   maxLength?: number | null,
 *   multiline?: boolean,
 *   mask?: boolean,
 *   routes?: Record<string, string>,
 *   url?: string,
 *   rows?: string[],
 *   columns?: string[],
 *   maxFiles?: number,
 *   allowedFiles?: "images" | "pdf" | "both",
 *   maxFileMb?: number,
 *   includeTime?: boolean,
 *   noPast?: boolean,
 *   noFuture?: boolean,
 *   prefillToday?: boolean,
 *   shuffle?: boolean,
 *   amountMode?: string,
 *   amountMinor?: number,
 *   amountFormula?: string,
 *   currency?: string,
 *   publishableKey?: string,
 *   [key: string]: any,
 * }} QuestionConfig
 */

/**
 * A rule: when `conditions` (a group, see `formConditions.js`) holds, apply
 * each of `actions` (show, hide, require, optional, enable, disable).
 * @typedef {{ conditions: any, actions: string[] }} QuestionLogic
 */

/**
 * One item in a `.lunaform` document (an input, a layout block or a section).
 * Every field is optional on purpose: the document is JSON from the drive,
 * `parseFormDocument` only guarantees the entries are objects, and a form
 * written by a newer Luna carries fields this version doesn't know — they pass
 * through untouched.
 *
 * `afterSection` is set on a section and says where the respondent goes once
 * it is done: `continue` (the next section), a section id, or `submit`.
 * `width` lays an item out beside its neighbour when it is `half`.
 *
 * @typedef {{
 *   id?: string,
 *   type?: string,
 *   label?: string,
 *   help?: string,
 *   required?: boolean,
 *   image?: string,
 *   imageAlt?: string,
 *   config?: QuestionConfig,
 *   logic?: QuestionLogic,
 *   afterSection?: string,
 *   routes?: Record<string, string>,
 *   width?: "full" | "half",
 *   hideLabel?: boolean,
 *   helpPosition?: string,
 *   prefill?: string,
 *   [key: string]: any,
 * }} FormQuestion
 */

/**
 * The bit of a stored response the summaries read. Deliberately looser than
 * `FormResponse` in `formDocument.js`: a summary only needs the answers, and
 * callers hand it records from tests and from the drive alike.
 * @typedef {{ answers?: Record<string, unknown> }} AnsweredRecord
 */

/** @type {Record<string, QuestionType>} */
export const QUESTION_TYPES = {
  short_text: {
    kind: "input",
    label: "Short answer",
    icon: Type,
    hint: "One line of text, like a name or a place.",
    summary: "list",
  },
  long_text: {
    kind: "input",
    label: "Long answer",
    icon: AlignLeft,
    hint: "A few sentences or paragraphs.",
    summary: "list",
  },
  choice: {
    kind: "input",
    label: "Multiple choice",
    icon: CircleDot,
    hint: "Pick exactly one option.",
    options: true,
    summary: "bars",
  },
  multi_choice: {
    kind: "input",
    label: "Checkboxes",
    icon: CheckSquare,
    hint: "Pick as many options as apply.",
    options: true,
    multi: true,
    summary: "bars",
  },
  dropdown: {
    kind: "input",
    label: "Dropdown",
    icon: ListOrdered,
    hint: "Pick one option from a compact list.",
    options: true,
    summary: "bars",
  },
  date: {
    kind: "input",
    label: "Date",
    icon: CalendarDays,
    hint: "A day on the calendar.",
    summary: "list",
  },
  yes_no: {
    kind: "input",
    label: "Yes or no",
    icon: ToggleLeft,
    hint: "A quick yes/no pick.",
    fixedOptions: ["Yes", "No"],
    summary: "bars",
  },
  number: {
    kind: "input",
    label: "Number",
    icon: Hash,
    hint: "A number, like a count, a price, or an age. Results show the total and the average.",
    summary: "number",
  },
  email: {
    kind: "input",
    label: "Email",
    icon: Mail,
    hint: "An email address. Luna checks that it looks like one.",
    summary: "list",
  },
  phone: {
    kind: "input",
    label: "Phone number",
    icon: Phone,
    hint: "A phone number, like a mobile or home line.",
    summary: "list",
  },
  url: {
    kind: "input",
    label: "Web address",
    icon: Globe,
    hint: "A web address, like a website or a profile link.",
    summary: "list",
  },
  password: {
    kind: "input",
    label: "Password",
    icon: KeyRound,
    hint: "Shows dots as people type. Use it for a PIN, not for real passwords.",
    summary: "list",
  },
  agree: {
    kind: "input",
    label: "Single checkbox",
    icon: FileCheck,
    hint: "One box, like agreeing to terms.",
    summary: "bars",
  },
  toggle: {
    kind: "input",
    label: "Switch",
    icon: ToggleRight,
    hint: "An on or off switch.",
    summary: "bars",
  },
  rating: {
    kind: "input",
    label: "Rating",
    icon: Star,
    hint: "Stars, like a score out of five.",
    summary: "rating",
  },
  scale: {
    kind: "input",
    label: "Scale",
    icon: Gauge,
    hint: "A row of numbers, like 1 to 10, with a label at each end.",
    summary: "rating",
  },
  slider: {
    kind: "input",
    label: "Slider",
    icon: SlidersHorizontal,
    hint: "A bar to drag to a number.",
    summary: "number",
  },
  time: {
    kind: "input",
    label: "Time",
    icon: Clock,
    hint: "A time of day, like 14:30.",
    summary: "list",
  },
  file: {
    kind: "input",
    label: "File",
    icon: Paperclip,
    hint: "A photo or PDF. Only people who can edit this form can open it.",
    summary: "list",
  },
  matrix: {
    kind: "input",
    label: "Grid",
    icon: Grid3x3,
    hint: "Rows to answer, with the same choices in each row.",
    summary: "matrix",
  },
  ranking: {
    kind: "input",
    label: "Ranking",
    icon: ArrowUpDown,
    hint: "People put the options in order.",
    options: true,
    noOther: true,
    summary: "ranking",
  },
  date_range: {
    kind: "input",
    label: "Date range",
    icon: CalendarRange,
    hint: "A start date and an end date.",
    summary: "list",
  },
  multi_file: {
    kind: "input",
    label: "Several files",
    icon: Files,
    hint: "Photos or PDFs, more than one. Only people who can edit this form can open them.",
    summary: "list",
  },
  signature: {
    kind: "input",
    label: "Signature",
    icon: FileSignature,
    hint: "People draw their signature with a finger or mouse.",
    summary: "list",
  },
  barcode: {
    kind: "input",
    label: "Barcode scan",
    icon: Barcode,
    hint: "People scan a barcode or QR code with their camera.",
    summary: "list",
  },
  auto_id: {
    kind: "input",
    label: "Auto number",
    icon: Hash,
    hint: "Luna numbers each response 1, 2, 3 and so on. People don't see it.",
    generated: true,
    summary: "list",
  },
  uuid: {
    kind: "input",
    label: "Unique ID",
    icon: FingerprintPattern,
    hint: "Luna gives each response a random ID. People don't see it.",
    generated: true,
    summary: "list",
  },
  payment: {
    kind: "input",
    label: "Payment",
    icon: CreditCard,
    hint: "Takes a card payment with Stripe before the answer is saved.",
    summary: "list",
  },
  section: {
    kind: "section",
    label: "Section",
    icon: Rows3,
    hint: "Starts a new page.",
    summary: "list",
  },
  text: {
    kind: "layout",
    label: "Text block",
    icon: FileText,
    hint: "A block of plain text shown to the respondent.",
    summary: "list",
  },
  heading: {
    kind: "layout",
    label: "Heading",
    icon: Heading,
    hint: "A large title that breaks up the form.",
    summary: "list",
  },
  rich_text: {
    kind: "layout",
    label: "Formatted text",
    icon: TextQuote,
    hint: "Text with paragraphs and bullet lists. Start a line with - for a bullet.",
    summary: "list",
  },
  divider: {
    kind: "layout",
    label: "Divider",
    icon: Minus,
    hint: "A thin line between parts of the form.",
    summary: "list",
  },
  image: {
    kind: "layout",
    label: "Image",
    icon: ImageIcon,
    hint: "A picture shown in the form.",
    summary: "list",
  },
  video: {
    kind: "layout",
    label: "Video",
    icon: Video,
    hint: "A video shown in the form.",
    summary: "list",
  },
};

/** Photos and PDFs a respondent may attach. */
export const FILE_ACCEPT = "image/jpeg,image/png,image/gif,image/webp,application/pdf,.jpg,.jpeg,.png,.gif,.webp,.pdf";
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp"]);
const FILE_EXT = new Set([...IMAGE_EXT, "pdf"]);

/** @param {string} name */
export function fileExt(name) {
  const base = String(name || "").split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** A picture already on the drive can sit on a question. */
export function isImageFileName(name) {
  return IMAGE_EXT.has(fileExt(name));
}

/** Respondent attachments: photos and PDFs only. */
export function isAllowedUploadName(name) {
  return FILE_EXT.has(fileExt(name));
}

/** Loose shape check — enough to catch a missing @ or a space. */
export function isEmailAddress(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value ?? "").trim());
}

/** Every registered type id, input, layout and section alike. */
export const QUESTION_TYPE_IDS = Object.keys(QUESTION_TYPES);

/** Type ids whose items take an answer. */
export const INPUT_TYPE_IDS = QUESTION_TYPE_IDS.filter((id) => QUESTION_TYPES[id].kind === "input");

/**
 * The add menu's groups, in order. Each group is a title and the type ids
 * under it.
 * @type {{ title: string, types: string[] }[]}
 */
// `payment` is left out until the responder payment input and lunad's Stripe
// verification exist; a form with a required payment question could not be sent.
export const ADDABLE_GROUPS = [
  { title: "Text", types: ["short_text", "long_text", "email", "phone", "url", "password"] },
  { title: "Choice", types: ["choice", "multi_choice", "dropdown", "yes_no", "agree", "toggle", "matrix", "ranking"] },
  { title: "Scale", types: ["number", "rating", "scale", "slider"] },
  { title: "Date and time", types: ["date", "time", "date_range"] },
  { title: "Files", types: ["file", "multi_file", "signature"] },
  { title: "Other", types: ["barcode", "auto_id", "uuid"] },
  { title: "Layout", types: ["section", "text", "rich_text", "heading", "divider", "image", "video"] },
];

/** @type {QuestionType} */
const FALLBACK_TYPE = {
  kind: "input",
  label: "Question",
  icon: HelpCircle,
  hint: "",
  summary: "list",
};

/**
 * Type info for `type`. Unknown future types degrade to a text-ish input card,
 * so they still take an answer.
 */
export function typeInfo(type) {
  return QUESTION_TYPES[type] || { ...FALLBACK_TYPE, label: type || "Question" };
}

/** Does this type take an answer? Unknown types count as inputs. */
export function isInputType(type) {
  return typeInfo(type).kind === "input";
}

/** Is this a layout block (text, heading, divider, image, video)? */
export function isLayoutType(type) {
  return typeInfo(type).kind === "layout";
}

/** Is this a section, which starts a new page? */
export function isSectionType(type) {
  return typeInfo(type).kind === "section";
}

/** Can a logic rule read this item's answer? Only input items can trigger a rule. */
export function canTriggerLogic(type) {
  return isInputType(type) && !typeInfo(type).generated;
}

/** Does Luna make up this item's value itself (auto number, unique ID)? People never see or answer it. */
export function isGeneratedType(type) {
  return Boolean(typeInfo(type).generated);
}

/**
 * Can a skip rule read this item's answer? Only types with a fixed set of
 * answers (options or yes/no) can be the trigger, because the rule picks one of
 * those answers to match.
 */
export function canTriggerSkip(type) {
  const info = typeInfo(type);
  return isInputType(type) && Boolean((info.options && !info.noOther) || info.fixedOptions);
}

/**
 * The range each number-picking type uses when its config has no value. One
 * table for the builder, the answer page, the summaries and lunad (shape.rs
 * uses the same numbers), so a cleared limit means the same thing everywhere.
 */
export const SCALE_DEFAULTS = {
  rating: { min: 1, max: 5 },
  scale: { min: 1, max: 5 },
  slider: { min: 0, max: 100, step: 1 },
};

/** Fresh per-type config bag for a new item. */
export function defaultConfig(type) {
  if (type === "matrix") return { rows: ["Row 1"], columns: ["Column 1", "Column 2"] };
  if (type === "ranking") return { options: ["Option 1", "Option 2"] };
  if (type === "multi_file") return { maxFiles: 5 };
  if (typeInfo(type).options) return { options: ["Option 1"] };
  switch (type) {
    case "rating":
      return { max: SCALE_DEFAULTS.rating.max };
    case "scale":
      return { min: SCALE_DEFAULTS.scale.min, max: SCALE_DEFAULTS.scale.max };
    case "slider":
      return { ...SCALE_DEFAULTS.slider };
    case "payment":
      return { amountMode: "fixed", amountMinor: 1000, currency: "usd" };
    default:
      return {};
  }
}

/**
 * The lowest and highest number a rating or scale question accepts, with the
 * shared defaults filled in for anything the owner left empty. A rating
 * always starts at 1, and a max of 0 means "not set", as lunad reads it.
 * @param {{ type?: string, config?: { min?: number, max?: number } }} question
 */
export function scaleRange(question) {
  const config = question?.config || {};
  const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  if (question?.type === "rating") {
    const max = finite(config.max);
    return { min: 1, max: max && max > 0 ? max : SCALE_DEFAULTS.rating.max };
  }
  return {
    min: finite(config.min) ?? SCALE_DEFAULTS.scale.min,
    max: finite(config.max) ?? SCALE_DEFAULTS.scale.max,
  };
}

/** The words for a true and a false answer on a checkbox or switch question, or null for any other type. */
export function booleanLabels(type) {
  if (type === "agree") return { yes: "Checked", no: "Not checked" };
  if (type === "toggle") return { yes: "On", no: "Off" };
  return null;
}

/** Types whose answers are picked from options the editor writes. */
export function hasEditableOptions(type) {
  return Boolean(typeInfo(type).options);
}

/**
 * Options a question offers, in display order. Blank and repeated options
 * are dropped: nobody can pick a blank pill, and two identical ones would
 * store the same answer.
 */
export function answerOptions(question) {
  const info = typeInfo(question?.type);
  if (info.fixedOptions) return info.fixedOptions;
  const options = question?.config?.options;
  if (!Array.isArray(options)) return [];
  const seen = new Set();
  return options.filter((o) => {
    if (typeof o !== "string" || !o.trim() || seen.has(o)) return false;
    seen.add(o);
    return true;
  });
}

/** The non-blank row labels a matrix question asks a respondent to answer. */
function matrixRows(question) {
  const rows = question?.config?.rows;
  return Array.isArray(rows) ? rows.filter((r) => typeof r === "string" && r.trim()) : [];
}

/**
 * Does an answer value count as filled in? Used for required gating. A layout
 * block or section takes no answer, so it never blocks a respondent.
 *
 * A switch (`toggle`) always sits in one position, so both `true` (on) and
 * `false` (off) count as answered. Only a missing value is unanswered.
 */
export function isAnswered(question, value) {
  if (question && !isInputType(question.type)) return true;
  // A single checkbox is answered only once it is ticked: "required" means it must be checked.
  if (question?.type === "agree") return value === true;
  if (question?.type === "toggle") return typeof value === "boolean";
  // A payment is answered once Stripe has returned its PaymentIntent id ("pi_...").
  if (question?.type === "payment") return typeof value === "string" && value.trim() !== "";
  // A ranking counts only once every option has a place, like lunad's ranking check.
  if (question?.type === "ranking") {
    return Array.isArray(value) && value.length > 0 && value.length === answerOptions(question).length;
  }
  // A grid counts only once every row has a pick. A grid with no rows yet needs at least one pick.
  if (question?.type === "matrix") {
    const picks = value && typeof value === "object" && !Array.isArray(value) ? value : null;
    if (!picks) return false;
    const rows = matrixRows(question);
    if (rows.length === 0) return Object.keys(picks).length > 0;
    return rows.every((row) => typeof picks[row] === "string" && picks[row] !== "");
  }
  if (Array.isArray(value)) return value.length > 0;
  if (question?.type === "date_range") {
    return Boolean(value && typeof value === "object" && value.start && value.end);
  }
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return value != null && String(value).trim() !== "";
}

/**
 * The sentence to show when a grid or date range is only half filled in, or
 * "" when the answer is fine. lunad refuses these shapes, so say so first.
 * @param {{ type?: string, config?: { rows?: unknown, options?: unknown } }} question
 * @param {unknown} value
 */
export function incompleteAnswerMessage(question, value) {
  if (question?.type === "matrix") {
    const rows = matrixRows(question);
    const picks = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const missing = rows.some((row) => !picks[row]);
    return missing && Object.keys(picks).length > 0 ? "Pick one choice in every row." : "";
  }
  if (question?.type === "ranking") {
    const total = answerOptions(question).length;
    const picked = Array.isArray(value) ? value.length : 0;
    return picked > 0 && picked < total ? "Put every option in order, once each." : "";
  }
  if (question?.type === "date_range") {
    /** @type {{ start?: string, end?: string }} */
    const range = value && typeof value === "object" ? value : {};
    const some = Boolean(range.start) || Boolean(range.end);
    return some && !(range.start && range.end) ? "Pick both a start date and an end date." : "";
  }
  return "";
}

/** What a password answer shows wherever it is displayed without `reveal`. */
export const PASSWORD_MASK = "********";

/**
 * Display string for an answer (tables, review screen, CSV). Checkbox
 * answers join with `separator`; CSV uses a line break so an option that
 * contains a comma stays readable.
 *
 * - `agree` and `toggle` show "Yes" or "No".
 * - `date_range` shows "start to end"; `matrix` shows one "Row: Column" per row.
 * - `ranking` shows "1. A, 2. B" in the order the respondent put them.
 * - `multi_file` shows the stored file names.
 * - `password` shows PASSWORD_MASK unless `options.reveal` is true. Responses
 *   tables and summaries never pass it; CSV export will pass `reveal: true`.
 * - `time` and every other type show the stored value as it is.
 *
 * @param {{ id?: string, type?: string, config?: any } | null | undefined} question
 * @param {unknown} value
 * @param {string} [separator]
 * @param {{ reveal?: boolean }} [options]
 */
export function formatAnswer(question, value, separator = ", ", options = {}) {
  if (value == null) return "";
  const type = question?.type;
  if (type === "password") {
    const text = String(value);
    if (text === "") return "";
    return options.reveal ? text : PASSWORD_MASK;
  }
  // A payment answer is the Stripe PaymentIntent id, shown as it is.
  if (type === "payment") return String(value);
  if (type === "ranking" && Array.isArray(value)) {
    return value.map((item, i) => `${i + 1}. ${item}`).join(separator);
  }
  if (Array.isArray(value)) return value.map(String).join(separator);
  if (question?.type === "yes_no") {
    if (value === "yes") return "Yes";
    if (value === "no") return "No";
  }
  if ((type === "agree" || type === "toggle") && typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (value && typeof value === "object") {
    if (question?.type === "date_range") {
      const range = /** @type {{ start?: string, end?: string }} */ (value);
      return [range.start, range.end].filter(Boolean).join(" to ");
    }
    // A grid answer: one "Row: Column" per row.
    return Object.entries(value)
      .map(([row, pick]) => `${row}: ${pick}`)
      .join(separator);
  }
  return String(value);
}

/**
 * A number from one answer, or `undefined`. Numbers and numeric text count;
 * booleans, lists, objects and blank text are ignored.
 * @param {unknown} value
 */
function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** The numeric answers in `answered`, in their original order. */
function numericAnswers(answered) {
  const numbers = [];
  for (const value of answered) {
    const n = finiteNumber(value);
    if (n !== undefined) numbers.push(n);
  }
  return numbers;
}

/** Round to two decimal places. */
function twoDecimals(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Ranking rows, best first, from each option's position total and how many
 * people placed it. `averagePosition` is 1 for first place, rounded to two
 * decimals, and `null` for an option nobody placed, which goes last. Ties keep
 * the option order. lunad sends these totals already folded for a whole form.
 * @param {Array<{ label: string, total: number, count: number }>} totals
 */
export function rankedRows(totals) {
  const rows = totals.map(({ label, total, count }) => ({
    label,
    averagePosition: count ? twoDecimals(total / count) : null,
    count,
  }));
  rows.sort((a, b) => {
    if (a.averagePosition === b.averagePosition) return 0;
    if (a.averagePosition === null) return 1;
    if (b.averagePosition === null) return -1;
    return a.averagePosition - b.averagePosition;
  });
  return rows;
}

/**
 * Fold responses into a per-question summary. Each summary kind has its own
 * shape:
 *
 * - `none`: layout blocks and sections, which have no answers.
 * - `number`: `total`, `count`, `average`, `min`, `max`, `median` (number and
 *   slider questions). `count` is how many answers were numbers.
 * - `rating`: `average` and `distribution` (`[{ value, count }]` from the
 *   lowest to the highest number). A range of more than 20 numbers lists
 *   only the numbers people picked.
 * - `bars`: `rows` (`[{ label, count }]`). Options with zero answers still
 *   show. Checkbox and switch questions use the rows "Yes" and "No".
 * - `matrix`: `rows`, `columns` and `counts`, where `counts[r][c]` is how many
 *   people picked column `c` for row `r`.
 * - `ranking`: `rows` (`[{ label, averagePosition, count }]`), best first.
 *   `averagePosition` is 1 for first place, rounded to two decimals, and
 *   `null` for an option nobody placed.
 * - `list`: `items`, one display string per answer, for text-ish types.
 *
 * Every kind except `none` also has `answered`, the number of non-empty
 * answers. Missing or malformed answers are skipped, never thrown on.
 *
 * @param {FormQuestion} question
 * @param {AnsweredRecord[]} responses latest-wins records
 */
export function summarizeAnswers(question, responses) {
  if (!question || !isInputType(question.type)) return { kind: "none" };
  const list = Array.isArray(responses) ? responses : [];
  const info = typeInfo(question.type);
  const answered = list
    .map((r) => (r && typeof r === "object" ? r.answers : null))
    .map((a) => (a && typeof a === "object" ? a[question.id] : undefined))
    .filter((v) => v != null && !(typeof v === "string" && v.trim() === "")
      && !(Array.isArray(v) && v.length === 0));

  if (info.summary === "number") {
    const numbers = numericAnswers(answered).sort((a, b) => a - b);
    const total = numbers.reduce((sum, n) => sum + n, 0);
    const count = numbers.length;
    const middle = Math.floor(count / 2);
    let median = null;
    if (count) median = count % 2 ? numbers[middle] : (numbers[middle - 1] + numbers[middle]) / 2;
    return {
      kind: "number",
      total,
      count,
      answered: answered.length,
      average: count ? total / count : null,
      min: count ? numbers[0] : null,
      max: count ? numbers[count - 1] : null,
      median,
    };
  }

  if (info.summary === "rating") {
    const { min, max } = scaleRange(question);
    const counts = new Map();
    // A short range keeps a row at zero; a huge one only lists what people picked.
    if (max - min <= 20) for (let n = min; n <= max; n += 1) counts.set(n, 0);
    const numbers = numericAnswers(answered);
    for (const n of numbers) counts.set(n, (counts.get(n) || 0) + 1);
    const distribution = [...counts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([value, count]) => ({ value, count }));
    const total = numbers.reduce((sum, n) => sum + n, 0);
    return {
      kind: "rating",
      answered: answered.length,
      average: numbers.length ? total / numbers.length : null,
      distribution,
    };
  }

  if (info.summary === "matrix") {
    const rows = matrixRows(question);
    const columns = Array.isArray(question.config?.columns)
      ? question.config.columns.filter((c) => typeof c === "string" && c.trim())
      : [];
    const counts = rows.map((row) => columns.map((column) =>
      answered.filter((v) => v && typeof v === "object" && !Array.isArray(v) && v[row] === column).length));
    return { kind: "matrix", rows, columns, counts, answered: answered.length };
  }

  if (info.summary === "ranking") {
    const options = answerOptions(question);
    const sums = new Map(options.map((o) => [o, { total: 0, count: 0 }]));
    for (const value of answered) {
      if (!Array.isArray(value)) continue;
      value.forEach((pick, index) => {
        const entry = sums.get(String(pick));
        if (entry) {
          entry.total += index + 1;
          entry.count += 1;
        }
      });
    }
    const rows = rankedRows([...sums.entries()].map(([label, { total, count }]) => ({ label, total, count })));
    return { kind: "ranking", rows, answered: answered.length };
  }

  if (info.summary === "bars") {
    if (question.type === "agree" || question.type === "toggle") {
      let yes = 0;
      let no = 0;
      for (const value of answered) {
        if (value === true) yes += 1;
        else if (value === false) no += 1;
      }
      return {
        kind: "bars",
        rows: [
          { label: "Yes", count: yes },
          { label: "No", count: no },
        ],
        answered: answered.length,
      };
    }
    const counts = new Map();
    for (const option of answerOptions(question)) counts.set(option, 0);
    for (const value of answered) {
      const picks = Array.isArray(value) ? value : [value];
      for (const pick of picks) {
        if (pick == null || typeof pick === "object") continue;
        const text = String(pick);
        // A yes/no answer is stored as "yes" or "no"; the rows read "Yes" and "No".
        let key = text;
        if (question.type === "yes_no" && text.toLowerCase() === "yes") key = "Yes";
        if (question.type === "yes_no" && text.toLowerCase() === "no") key = "No";
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    const rows = [...counts.entries()].map(([label, count]) => ({ label, count }));
    return { kind: "bars", rows, answered: answered.length };
  }
  return {
    kind: "list",
    items: answered.map((v) => formatAnswer(question, v)),
    answered: answered.length,
  };
}

/** What people see after sending when the form has no thank-you message of its own. */
export const DEFAULT_THANK_YOU = "Response submitted.";

export { buildItemStates } from "../../../lib/formLogic.js";

/**
 * The items a respondent sees for these answers, in display order: logic
 * rules, variables and section routing all applied (see `computeFlow`).
 *
 * @param {any[]} items
 * @param {Record<string, unknown>} answers
 * @param {Array<{ id: string, expression: string }>} [variables]
 * @returns {any[]}
 */
export function visibleQuestions(items, answers, variables = []) {
  const list = Array.isArray(items) ? items : [];
  const flow = computeFlow(list, answers ?? {}, new Date(), variables);
  return list.filter((item) => item && flow.get(item.id)?.visible === true);
}

/**
 * A function from answers to the items that are visible for them, in display
 * order. Like buildItemStates, it returns the same array for the same answers
 * object, so callers can memoize on it.
 *
 * @param {any[]} items
 * @param {Array<{ id: string, expression: string }>} [variables]
 * @returns {(answers: Record<string, unknown>) => any[]}
 */
export function buildQuestionVisibility(items, variables = []) {
  const list = Array.isArray(items) ? items : [];
  let lastAnswers;
  /** @type {any[] | null} */
  let lastResult = null;
  return (answers) => {
    if (lastResult && answers === lastAnswers) return lastResult;
    lastAnswers = answers;
    lastResult = visibleQuestions(list, answers, variables);
    return lastResult;
  };
}
