/**
 * The shared form document inside a Yjs doc.
 *
 * Text files sync a Y.Text. A form syncs a Y.Map so two people can edit
 * different questions without clobbering each other's JSON. The file on
 * the drive is still the pretty JSON envelope — `readForm` / `writeForm`
 * are the only translation.
 *
 *   form (Y.Map)
 *     version
 *     title, description   Y.Text
 *     settings     Y.Map of primitives
 *     questions    Y.Array of Y.Map
 *       v, id, type, required, image
 *       label, help, imageAlt   Y.Text
 *       config        Y.Map: the scalar options (CONFIG_SCALARS: allowOther, min, max,
 *                     placeholder, mask, maxLength, step ... text options are Y.Text),
 *                     options, rows, columns -> Y.Array of Y.Map { id, label: Y.Text }
 *                     (rows and columns are the matrix question's two lists)
 *       logic         Y.Map: conditions (the rule's Group as one JSON string, so
 *                     two people editing one rule last-writer-wins on the whole
 *                     rule), actions (Y.Array of strings, so toggles merge)
 *     variables    Y.Array of Y.Map { id, name: Y.Text, expression: Y.Text },
 *                  so two people editing different variables never clobber
 *                  each other and two people typing in one formula merge
 *       width        "half" only; a full-width question has no key
 *       afterSection string only; "continue" (the default) has no key
 *       config.routes  Y.Map<string, string>: option label -> section id or "submit"
 *       config.url     string: the video link of a video question
 *       hideLabel      true only; helpPosition "above" only (default "below");
 *       prefill        Y.Text: the typed starting answer
 *     any other key (config.rows ...)
 *       is its own entry on the map that owns it. Objects become Y.Map and
 *       lists become Y.Array, so two people changing different keys, or
 *       different entries of one list, never overwrite each other.
 *
 * Every piece of text people type is a Y.Text, so two people typing in the
 * same field merge instead of overwriting each other. Option ids only live
 * in the Y.Doc (the file stores plain strings); they keep React keys and
 * animations stable while people edit.
 *
 * Yjs types can't be read before they're in a document, and a type that
 * was deleted can't be inserted again. New questions are built with
 * `buildQuestion` (writes only), and a move inserts a fresh copy.
 */

import * as Y from "yjs";
import { sanitizeLogic } from "./formLogic.js";
import {
  canonicalSettings,
  cleanVariables,
  parseFormDocument,
  serializeFormDocument,
} from "./formDocument.js";

/**
 * The question shape is shared with the builder UI — one definition, so a
 * field added there reaches the doc adapter too.
 *
 * @typedef {import("../components/files/forms/questionTypes.js").FormQuestion} FormQuestion
 * @typedef {import("../components/files/forms/questionTypes.js").QuestionConfig} QuestionConfig
 * @typedef {import("../components/files/forms/questionTypes.js").QuestionLogic} QuestionLogic
 */

/**
 * A question as the builder or the file hands it over: the shared shape plus
 * the record version the doc stores alongside it.
 * @typedef {FormQuestion & { v?: number }} QuestionInput
 */

/**
 * A `.lunaform` document. Every field is optional because it comes off the
 * drive: `parseFormDocument` fills the gaps, and unknown top-level keys ride
 * along as their own map entries so a newer Luna's fields survive a save here.
 *
 * @typedef {{
 *   version?: number,
 *   title?: string,
 *   description?: string,
 *   settings?: Record<string, unknown>,
 *   questions?: FormQuestion[],
 *   [key: string]: any,
 * }} FormDoc
 */

/**
 * A partial question from the builder. `config: { options: null }` drops the
 * option list when a type change stops taking choices; `logic: null` clears
 * skip logic. Every field is optional — only what is present gets written.
 *
 * `width` is "full" or "half"; `afterSection` is "continue", "submit" or a
 * section id. `config.routes` replaces the whole option-to-section map, and
 * null clears it.
 *
 * @typedef {{
 *   label?: string,
 *   help?: string,
 *   imageAlt?: string,
 *   hideLabel?: boolean | null,
 *   helpPosition?: "above" | "below" | null,
 *   prefill?: string | null,
 *   type?: string,
 *   required?: boolean,
 *   image?: string,
 *   width?: "full" | "half" | null,
 *   afterSection?: string | null,
 *   config?: (QuestionConfig & { routes?: Record<string, string> | null, url?: string | null, [key: string]: unknown }) | null,
 *   logic?: QuestionLogic | null,
 *   [key: string]: unknown,
 * }} QuestionPatch
 */

/**
 * One row per scalar config option. `text` is a Y.Text, so typed words merge.
 * `bool` is stored only when true. `number` is stored when finite, and above
 * zero when `positive`. `enum` is stored only when it is one of `values` and
 * not `fallback`, the default that has no key. `string` is a plain string
 * (a code or a key, not typed prose, so it is not a Y.Text). A patch with null,
 * "" or false removes the key. A new scalar option is a new row here.
 * @typedef {{
 *   key: string,
 *   kind: "text" | "string" | "bool" | "number" | "enum",
 *   positive?: boolean,
 *   integer?: boolean,
 *   values?: string[],
 *   fallback?: string,
 * }} ScalarRow
 */
/** @type {ScalarRow[]} */
const CONFIG_SCALARS = [
  { key: "allowOther", kind: "bool" },
  { key: "min", kind: "number" },
  { key: "max", kind: "number" },
  { key: "placeholder", kind: "text" },
  { key: "mask", kind: "text" },
  { key: "minLabel", kind: "text" },
  { key: "maxLabel", kind: "text" },
  { key: "maxLength", kind: "number", positive: true },
  { key: "step", kind: "number", positive: true },
  { key: "multiline", kind: "bool" },
  { key: "includeTime", kind: "bool" },
  { key: "noPast", kind: "bool" },
  { key: "noFuture", kind: "bool" },
  { key: "prefillToday", kind: "bool" },
  { key: "shuffle", kind: "bool" },
  { key: "maxFiles", kind: "number", positive: true },
  { key: "maxFileMb", kind: "number", positive: true },
  { key: "allowedFiles", kind: "enum", values: ["images", "pdf", "both"], fallback: "both" },
  // Payment question. amountMinor is whole smallest units (1250 is 12.50 dollars, 500 is 500 yen),
  // never a float, and above zero. The builder and lunad both read this one field.
  { key: "amountMode", kind: "enum", values: ["fixed", "formula"], fallback: "fixed" },
  { key: "amountMinor", kind: "number", positive: true, integer: true },
  { key: "amountFormula", kind: "text" },
  { key: "currency", kind: "string" },
  { key: "publishableKey", kind: "string" },
];

const QUESTION_KEYS = [
  "v", "id", "type", "label", "help", "required", "image", "imageAlt", "width", "afterSection", "config", "logic",
  "hideLabel", "helpPosition", "prefill",
];
/** Config lists of plain labels. Each is a Y.Array of Y.Map { id, label: Y.Text }. */
const LIST_KEYS = ["options", "rows", "columns"];
/** The id list that goes with each list key. It only exists on a read for the builder; it is never stored. */
const LIST_ID_KEYS = { options: "optionIds", rows: "rowIds", columns: "columnIds" };
const CONFIG_KEYS = [
  ...LIST_KEYS,
  ...Object.values(LIST_ID_KEYS),
  "routes",
  "url",
  ...CONFIG_SCALARS.map((row) => row.key),
];
/** The only section-routing target that is not a section id. */
const SUBMIT = "submit";
/** The default `afterSection`; stored as no key at all. */
const CONTINUE = "continue";
const SETTING_KEYS = [
  "responseLimit",
  "allowEdits",
  "collecting",
  "thankYou",
  "closeOn",
  "maxResponses",
  "submitText",
  "redirectUrl",
  "allowRefill",
  "refillText",
  "prefillFromUrl",
  "autoDeleteDays",
  "closedMessage",
  "fullMessage",
  "autoSave",
];
const FORM_KEYS = ["version", "title", "description", "settings", "variables", "questions"];
const VARIABLE_KEYS = ["id", "name", "expression"];

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function randomId() {
  const buf = new Uint8Array(4);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** @param {Y.Doc} ydoc */
export function formMap(ydoc) {
  return ydoc.getMap("form");
}

/** @param {unknown} value */
function textOf(value) {
  if (value instanceof Y.Text) return value.toString();
  return typeof value === "string" ? value : "";
}

/**
 * Change a Y.Text to `next` with the smallest edit: keep the shared prefix
 * and suffix, replace the middle. Concurrent typing elsewhere in the field
 * survives because only the changed span is touched.
 * @param {Y.Text} ytext
 * @param {string} next
 */
export function setYText(ytext, next) {
  const prev = ytext.toString();
  if (prev === next) return;
  let start = 0;
  const max = Math.min(prev.length, next.length);
  while (start < max && prev[start] === next[start]) start += 1;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev -= 1;
    endNext -= 1;
  }
  const apply = () => {
    if (endPrev > start) ytext.delete(start, endPrev - start);
    if (endNext > start) ytext.insert(start, next.slice(start, endNext));
  };
  if (ytext.doc) ytext.doc.transact(apply);
  else apply();
}

/** Write `text` into `map[key]`, creating the Y.Text on first use. */
function setTextField(map, key, text) {
  const current = map.get(key);
  if (current instanceof Y.Text) {
    setYText(current, text);
  } else {
    map.set(key, new Y.Text(text));
  }
}

/**
 * A plain JSON value as Yjs types: objects become Y.Map and lists become
 * Y.Array, so concurrent edits to different keys or entries merge.
 * @param {unknown} value
 * @returns {unknown}
 */
function toY(value) {
  if (Array.isArray(value)) {
    const list = new Y.Array();
    const items = value.filter((item) => item !== undefined).map(toY);
    if (items.length) list.push(items);
    return list;
  }
  if (isObject(value)) {
    const map = new Y.Map();
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) map.set(key, toY(item));
    }
    return map;
  }
  return value;
}

/**
 * The plain JSON a value written with `toY` stands for.
 * @param {unknown} value
 * @returns {any}
 */
function fromY(value) {
  if (value instanceof Y.Array) return value.toArray().map(fromY);
  if (value instanceof Y.Map) {
    /** @type {Record<string, unknown>} */
    const out = {};
    value.forEach((item, key) => {
      out[key] = fromY(item);
    });
    return out;
  }
  if (value instanceof Y.Text) return value.toString();
  return value;
}

/**
 * Write every key of `obj` that is not in `known` onto `map`, each as its
 * own entry. A key that was on the map but is no longer in `obj` is removed.
 * @param {Y.Map<unknown>} map
 * @param {Record<string, unknown>} obj
 * @param {string[]} known
 */
function writeExtras(map, obj, known) {
  const skip = new Set(known);
  for (const key of [...map.keys()]) {
    if (!skip.has(key) && !(key in obj)) map.delete(key);
  }
  for (const [key, value] of Object.entries(obj)) {
    if (!skip.has(key) && value !== undefined) map.set(key, toY(value));
  }
}

/**
 * Every entry of `map` that is not in `known`, as plain JSON.
 * @param {Y.Map<unknown>} map
 * @param {string[]} known
 * @returns {Record<string, any>}
 */
function readExtras(map, known) {
  const skip = new Set(known);
  /** @type {Record<string, any>} */
  const out = {};
  map.forEach((value, key) => {
    if (!skip.has(key)) out[key] = fromY(value);
  });
  return out;
}

/**
 * Is this a logic group (`{ type: "group", items: [...] }`)?
 * @param {any} value
 */
function isGroup(value) {
  return isObject(value) && value.type === "group" && Array.isArray(value.items);
}

/**
 * A question's `logic` as Yjs, or null when it holds no rule. The conditions
 * are stored as one JSON string; the actions as a Y.Array of strings.
 * @param {any} logic
 */
function buildLogic(logic) {
  if (!isObject(logic) || !isGroup(logic.conditions) || !Array.isArray(logic.actions)) return null;
  const map = new Y.Map();
  map.set("conditions", JSON.stringify(logic.conditions));
  const actions = new Y.Array();
  const list = logic.actions.filter((action) => typeof action === "string");
  if (list.length) actions.push(list);
  map.set("actions", actions);
  return map;
}

/**
 * The plain `{ conditions, actions }` a logic map stands for, or null when the
 * conditions are not valid JSON for a group or the actions are not a list.
 * @param {Y.Map<unknown>} map
 * @returns {{ conditions: any, actions: string[] } | null}
 */
function readLogic(map) {
  const text = map.get("conditions");
  const actions = map.get("actions");
  if (typeof text !== "string" || !(actions instanceof Y.Array)) return null;
  let conditions;
  try {
    conditions = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isGroup(conditions)) return null;
  return { conditions, actions: actions.toArray().filter((action) => typeof action === "string") };
}

/** @param {{ id?: string, label: string }} option */
function buildOption(option) {
  const map = new Y.Map();
  map.set("id", option.id || randomId());
  map.set("label", new Y.Text(option.label));
  return map;
}

/**
 * Options arrive as plain strings from the file, or as `{id, label}` when a
 * move copies a question and should keep its option ids.
 * @param {unknown} raw
 * @returns {{ id?: string, label: string }[]}
 */
function optionEntries(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((o) => {
      if (typeof o === "string") return { label: o };
      if (isObject(o) && typeof o.label === "string") {
        return { id: typeof o.id === "string" ? o.id : undefined, label: o.label };
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * Option label -> target as a Y.Map, or null when there is no route to keep.
 * Blank labels and targets are dropped.
 * @param {unknown} raw
 */
function buildRoutes(raw) {
  if (!isObject(raw)) return null;
  const entries = Object.entries(raw).filter(
    ([option, target]) => option && typeof target === "string" && target,
  );
  if (!entries.length) return null;
  const map = new Y.Map();
  for (const [option, target] of entries) map.set(option, target);
  return map;
}

/** @param {Y.Map<unknown>} routes */
function readRoutes(routes) {
  /** @type {Record<string, string>} */
  const out = {};
  routes.forEach((target, option) => {
    if (typeof target === "string") out[option] = target;
  });
  return out;
}

/**
 * The labels of a question's options, read from its config map.
 * @param {Y.Map<unknown>} config
 * @returns {string[]}
 */
function optionLabels(config) {
  const list = config.get("options");
  if (!(list instanceof Y.Array)) return [];
  return list.toArray().filter((o) => o instanceof Y.Map).map((o) => textOf(o.get("label")));
}

/**
 * Does `value` belong in the doc for this row? Anything else is not stored.
 * @param {ScalarRow} row
 * @param {unknown} value
 */
function scalarStored(row, value) {
  if (row.kind === "text" || row.kind === "string") return typeof value === "string" && value !== "";
  if (row.kind === "bool") return value === true;
  if (row.kind === "number") {
    return typeof value === "number" && Number.isFinite(value) && (!row.positive || value > 0) && (!row.integer || Number.isInteger(value));
  }
  return typeof value === "string" && (row.values ?? []).includes(value) && value !== row.fallback;
}

/**
 * Write one scalar config option, or remove its key when the value is not stored.
 * @param {Y.Map<unknown>} config
 * @param {ScalarRow} row
 * @param {unknown} value
 */
function setConfigScalar(config, row, value) {
  if (!scalarStored(row, value)) config.delete(row.key);
  else if (row.kind === "text") setTextField(config, row.key, String(value));
  else config.set(row.key, value);
}

/**
 * Read every stored scalar config option into `out` as a plain value.
 * @param {Y.Map<unknown>} config
 * @param {Record<string, unknown>} out
 */
function readConfigScalars(config, out) {
  for (const row of CONFIG_SCALARS) {
    const value = row.kind === "text" ? textOf(config.get(row.key)) : config.get(row.key);
    if (scalarStored(row, value)) out[row.key] = value;
  }
}

/** A fresh config map — writes only, safe before integration. */
function buildConfig(src) {
  const raw = isObject(src) ? src : {};
  const config = new Y.Map();
  writeExtras(config, raw, CONFIG_KEYS);
  for (const key of LIST_KEYS) {
    if (!Array.isArray(raw[key])) continue;
    const list = new Y.Array();
    const entries = optionEntries(raw[key]);
    if (entries.length) list.push(entries.map(buildOption));
    config.set(key, list);
  }
  for (const row of CONFIG_SCALARS) setConfigScalar(config, row, raw[row.key]);
  if (typeof raw.url === "string" && raw.url) config.set("url", raw.url);
  const routes = buildRoutes(raw.routes);
  if (routes) config.set("routes", routes);
  return config;
}

/**
 * A fresh question map — writes only, never reads, so it is safe before
 * the map is inserted into the document.
 * @param {QuestionInput} question
 */
export function buildQuestion(question) {
  const src = isObject(question) ? question : {};
  const map = new Y.Map();
  writeExtras(map, src, QUESTION_KEYS);
  map.set("v", typeof src.v === "number" ? src.v : 1);
  map.set("id", typeof src.id === "string" ? src.id : "");
  map.set("type", typeof src.type === "string" ? src.type : "short_text");
  map.set("label", new Y.Text(typeof src.label === "string" ? src.label : ""));
  map.set("help", new Y.Text(typeof src.help === "string" ? src.help : ""));
  if (src.required === true) map.set("required", true);
  if (typeof src.image === "string" && src.image) map.set("image", src.image);
  if (src.width === "half") map.set("width", "half");
  if (typeof src.afterSection === "string" && src.afterSection && src.afterSection !== CONTINUE) {
    map.set("afterSection", src.afterSection);
  }
  if (typeof src.imageAlt === "string" && src.imageAlt) {
    map.set("imageAlt", new Y.Text(src.imageAlt));
  }
  if (src.hideLabel === true) map.set("hideLabel", true);
  if (src.helpPosition === "above") map.set("helpPosition", "above");
  if (typeof src.prefill === "string" && src.prefill) map.set("prefill", new Y.Text(src.prefill));
  map.set("config", buildConfig(src.config));
  const logic = buildLogic(src.logic);
  if (logic) map.set("logic", logic);
  return map;
}

/**
 * @param {Y.Map<unknown>} config
 * @param {boolean} withIds
 */
function readConfig(config, withIds) {
  /** @type {Record<string, unknown>} */
  const out = readExtras(config, CONFIG_KEYS);
  for (const key of LIST_KEYS) {
    const list = config.get(key);
    if (!(list instanceof Y.Array)) continue;
    const items = list.toArray().filter((o) => o instanceof Y.Map);
    out[key] = items.map((o) => textOf(o.get("label")));
    if (withIds) out[LIST_ID_KEYS[key]] = items.map((o) => String(o.get("id") || ""));
  }
  readConfigScalars(config, out);
  const url = config.get("url");
  if (typeof url === "string" && url) out.url = url;
  const routes = config.get("routes");
  if (routes instanceof Y.Map) {
    const plain = readRoutes(routes);
    if (Object.keys(plain).length) out.routes = plain;
  }
  return out;
}

/**
 * @param {Y.Map<unknown>} map
 * @param {boolean} withIds
 */
function readQuestion(map, withIds) {
  /** @type {Record<string, unknown>} */
  const out = {
    ...readExtras(map, QUESTION_KEYS),
    v: typeof map.get("v") === "number" ? map.get("v") : 1,
    id: typeof map.get("id") === "string" ? map.get("id") : "",
    type: typeof map.get("type") === "string" ? map.get("type") : "short_text",
    label: textOf(map.get("label")),
  };
  if (map.get("required") === true) out.required = true;
  const help = textOf(map.get("help"));
  if (help) out.help = help;
  const image = map.get("image");
  if (typeof image === "string" && image) out.image = image;
  if (map.get("width") === "half") out.width = "half";
  if (map.get("hideLabel") === true) out.hideLabel = true;
  if (map.get("helpPosition") === "above") out.helpPosition = "above";
  const prefill = textOf(map.get("prefill"));
  if (prefill) out.prefill = prefill;
  const afterSection = map.get("afterSection");
  if (typeof afterSection === "string" && afterSection) out.afterSection = afterSection;
  const imageAlt = textOf(map.get("imageAlt"));
  if (imageAlt) out.imageAlt = imageAlt;
  const config = map.get("config");
  out.config = config instanceof Y.Map ? readConfig(config, withIds) : {};
  const logic = map.get("logic");
  if (logic instanceof Y.Map) {
    const plain = readLogic(logic);
    if (plain) out.logic = plain;
  }
  return out;
}

/** A fresh settings map from any settings object. */
function buildSettings(src) {
  const canon = canonicalSettings(src);
  const settings = new Y.Map();
  writeExtras(settings, canon, SETTING_KEYS);
  for (const key of SETTING_KEYS) {
    // Empty string and null are real defaults — keep them so a re-read
    // canonicalizes the same way parseFormDocument does. maxResponses
    // stores 0 for "no limit" because Y.Map values can't be null.
    const value = canon[key];
    settings.set(key, key === "maxResponses" ? (value ?? 0) : value);
  }
  return settings;
}

/**
 * A fresh variable map. Writes only, so it is safe before insertion; every
 * piece of text is a Y.Text.
 * @param {{ id: string, name?: string, expression?: string }} variable
 */
function buildVariable(variable) {
  const map = new Y.Map();
  writeExtras(map, variable, VARIABLE_KEYS);
  map.set("id", variable.id);
  map.set("name", new Y.Text(variable.name ?? ""));
  map.set("expression", new Y.Text(variable.expression ?? ""));
  return map;
}

/** @param {unknown} list */
function readVariables(list) {
  if (!(list instanceof Y.Array)) return [];
  return cleanVariables(
    list
      .toArray()
      .filter((item) => item instanceof Y.Map)
      .map((item) => ({
        ...readExtras(item, VARIABLE_KEYS),
        id: item.get("id"),
        name: textOf(item.get("name")),
        expression: textOf(item.get("expression")),
      })),
  );
}

/** @param {Y.Map<unknown>} settings */
function readSettings(settings) {
  /** @type {Record<string, unknown>} */
  const raw = {};
  settings.forEach((value, key) => {
    raw[key] = fromY(value);
  });
  if (raw.maxResponses === 0) raw.maxResponses = null;
  return canonicalSettings(raw);
}

/**
 * Replace the shared map with `doc`.
 * @param {Y.Doc} ydoc
 * @param {FormDoc} doc
 */
export function writeForm(ydoc, doc) {
  const map = formMap(ydoc);
  const src = isObject(doc) ? doc : {};
  ydoc.transact(() => {
    writeExtras(map, src, FORM_KEYS);
    map.set("version", typeof src.version === "number" ? src.version : 1);
    map.set("title", new Y.Text(typeof src.title === "string" ? src.title : ""));
    map.set("description", new Y.Text(typeof src.description === "string" ? src.description : ""));
    map.set("settings", buildSettings(src.settings));
    const variables = new Y.Array();
    const vars = cleanVariables(src.variables);
    if (vars.length) variables.push(vars.map(buildVariable));
    map.set("variables", variables);
    const questions = new Y.Array();
    const list = Array.isArray(src.questions) ? src.questions.filter(isObject) : [];
    if (list.length) questions.push(list.map(buildQuestion));
    map.set("questions", questions);
  });
}

/**
 * Plain document, or null when the map has never been seeded.
 * `withIds` adds `config.optionIds` for the builder; never serialize that.
 * @param {Y.Doc} ydoc
 * @param {{ withIds?: boolean }} [opts]
 * @returns {Record<string, any> | null}
 */
export function readForm(ydoc, { withIds = false } = {}) {
  return readFormWith(ydoc, (question) => readQuestion(question, withIds));
}

/**
 * @param {Y.Doc} ydoc
 * @param {(question: Y.Map<unknown>) => Record<string, unknown>} read
 * @returns {Record<string, any> | null}
 */
function readFormWith(ydoc, read) {
  const map = formMap(ydoc);
  if (map.size === 0) return null;
  const settings = map.get("settings");
  const questions = map.get("questions");
  return {
    ...readExtras(map, FORM_KEYS),
    version: typeof map.get("version") === "number" ? map.get("version") : 1,
    title: textOf(map.get("title")),
    description: textOf(map.get("description")),
    settings: settings instanceof Y.Map ? readSettings(settings) : canonicalSettings(null),
    variables: readVariables(map.get("variables")),
    questions: questions instanceof Y.Array
      ? questions
        .toArray()
        .filter((q) => q instanceof Y.Map)
        .map(read)
      : [],
  };
}

/**
 * Keep unchanged question objects while the builder is listening. Yjs
 * batches local and remote changes before firing the document update.
 * @param {Y.Doc} ydoc
 */
export function observeForm(ydoc) {
  const form = formMap(ydoc);
  const questions = new WeakMap();
  /** Cached plain questions (no builder-only option ids) for serializing. */
  const plainQuestions = new WeakMap();
  /** @type {ReturnType<typeof readForm>} */
  let previous = null;
  /** @param {Y.YEvent<any>[]} events */
  function invalidate(events) {
    const list = form.get("questions");
    for (const event of events) {
      // Walk up the changed branch to the question that owns it.
      let type = event.target;
      while (type.parent && type.parent !== list && type.parent !== form) {
        type = type.parent;
      }
      if (type.parent === list) {
        questions.delete(type);
        plainQuestions.delete(type);
      }
    }
  }
  form.observeDeep(invalidate);
  return {
    read: () => {
      const next = readFormWith(ydoc, (question) => {
        let value = questions.get(question);
        if (!value) {
          value = readQuestion(question, true);
          questions.set(question, value);
        }
        return value;
      });
      if (next && previous && next.questions.length === previous.questions.length &&
          next.questions.every((question, index) => question === previous.questions[index])) {
        next.questions = previous.questions;
      }
      previous = next;
      return next;
    },
    /** Canonical file JSON, reusing unchanged question objects like `read`. */
    serialize: () => {
      const next = readFormWith(ydoc, (question) => {
        let value = plainQuestions.get(question);
        if (!value) {
          value = readQuestion(question, false);
          plainQuestions.set(question, value);
        }
        return value;
      });
      return next ? serializeFormDocument(next) : "";
    },
    dispose: () => form.unobserveDeep(invalidate),
  };
}

/** Pretty JSON for the file on the drive. Empty until seeded. */
export function serializeForm(ydoc) {
  const doc = readForm(ydoc);
  return doc ? serializeFormDocument(doc) : "";
}

/**
 * Seed from file bytes. Returns the canonical JSON that serialize will
 * produce, so the editor's dirty baseline can match without a second parse.
 * @param {Y.Doc} ydoc
 * @param {string} content
 */
export function seedForm(ydoc, content) {
  const parsed = parseFormDocument(content);
  const doc = parsed.ok ? parsed.doc : { version: 1, title: "", description: "", settings: {}, questions: [] };
  if (formMap(ydoc).size === 0) writeForm(ydoc, doc);
  else mergeForm(ydoc, doc);
  return serializeForm(ydoc);
}

/**
 * Fill a form that already has content without replacing another editor's
 * questions. Questions and variables are matched by id; a seed only adds the
 * ones the live document does not have. This is what makes a late or offline
 * seed merge instead of resolving a whole Y.Array key in one direction.
 * @param {Y.Doc} ydoc
 * @param {FormDoc} doc
 */
function mergeForm(ydoc, doc) {
  const map = formMap(ydoc);
  const src = isObject(doc) ? doc : {};
  ydoc.transact(() => {
    if (!map.has("version")) {
      map.set("version", typeof src.version === "number" ? src.version : 1);
    }
    if (!(map.get("title") instanceof Y.Text)) {
      map.set("title", new Y.Text(typeof src.title === "string" ? src.title : ""));
    }
    if (!(map.get("description") instanceof Y.Text)) {
      map.set("description", new Y.Text(typeof src.description === "string" ? src.description : ""));
    }
    if (!(map.get("settings") instanceof Y.Map)) {
      map.set("settings", buildSettings(src.settings));
    }
    const questions = questionsArray(ydoc);
    const known = new Set(
      questions
        .toArray()
        .filter((question) => question instanceof Y.Map)
        .map((question) => question.get("id")),
    );
    const incoming = Array.isArray(src.questions) ? src.questions.filter(isObject) : [];
    for (const question of incoming) {
      if (!question.id || known.has(question.id)) continue;
      questions.push([buildQuestion(question)]);
      known.add(question.id);
    }
    const variables = map.get("variables");
    const list = variables instanceof Y.Array ? variables : new Y.Array();
    if (!(variables instanceof Y.Array)) map.set("variables", list);
    const knownVariables = new Set(
      list
        .toArray()
        .filter((variable) => variable instanceof Y.Map)
        .map((variable) => variable.get("id")),
    );
    for (const variable of cleanVariables(src.variables)) {
      if (!variable.id || knownVariables.has(variable.id)) continue;
      list.push([buildVariable(variable)]);
      knownVariables.add(variable.id);
    }
  });
}

/** @param {Y.Doc} ydoc */
export function formIsEmpty(ydoc) {
  return formMap(ydoc).size === 0;
}

/**
 * CollabDocSync adapter. The default text adapter is untouched; forms opt in.
 * @returns {import("../components/files/collabDocSync.js").DocAdapter}
 */
export function formCollabAdapter() {
  return {
    isEmpty: (ydoc) => formIsEmpty(ydoc),
    seed: (ydoc, content) => { seedForm(ydoc, content); },
    serialize: (ydoc) => serializeForm(ydoc),
    // A form must not broadcast a fallback seed into a room that already has
    // editors: the seed's whole question array can win over theirs.
    seedBesidePeers: false,
    // The deterministic double-seed check compares the live form with the
    // exact seed it started from. A form that has not changed can be cleared
    // and synced from the lowest peer instead of merging two seeds.
    matchesSeed: (ydoc, seed) => serializeForm(ydoc) === seedFormSnapshot(seed),
    clear: (ydoc) => {
      const map = formMap(ydoc);
      for (const key of [...map.keys()]) map.delete(key);
    },
  };
}

/** Canonical JSON for file bytes, without touching a Y.Doc. */
export function seedFormSnapshot(content) {
  const parsed = parseFormDocument(content);
  if (!parsed.ok || !parsed.doc) return "";
  const probe = new Y.Doc();
  try {
    return seedForm(probe, content);
  } finally {
    probe.destroy();
  }
}

/** @param {Y.Doc} ydoc */
function questionsArray(ydoc) {
  let questions = formMap(ydoc).get("questions");
  if (!(questions instanceof Y.Array)) {
    questions = new Y.Array();
    formMap(ydoc).set("questions", questions);
  }
  return /** @type {Y.Array<Y.Map<unknown>>} */ (questions);
}

/** @param {Y.Doc} ydoc @param {string} id */
function questionIndex(ydoc, id) {
  return questionsArray(ydoc)
    .toArray()
    .findIndex((item) => item instanceof Y.Map && item.get("id") === id);
}

/** @param {Y.Doc} ydoc @param {string} id */
function questionMap(ydoc, id) {
  const list = questionsArray(ydoc);
  const idx = list.toArray().findIndex((item) => item instanceof Y.Map && item.get("id") === id);
  return idx >= 0 ? list.get(idx) : null;
}

/**
 * Is `target` a place a section can send people: "submit", or the id of a
 * section that is still in the form? Backward jumps are fine.
 * @param {ReadonlySet<unknown>} sections
 * @param {unknown} target
 */
function isSectionTarget(sections, target) {
  return target === SUBMIT || (typeof target === "string" && sections.has(target));
}

/**
 * Drop section routing that can no longer be followed. A question's
 * `afterSection` resets to "continue" when its section is gone, and an option
 * route is deleted when its section is gone or when its option label is no
 * longer in `config.options`. Items on a removed section stay where they are.
 * @param {Y.Doc} ydoc
 */
function pruneSectionReferences(ydoc) {
  const list = questionsArray(ydoc).toArray();
  const sections = new Set(list.filter((item) => item.get("type") === "section").map((item) => item.get("id")));
  for (const item of list) {
    if (item.has("afterSection") && !isSectionTarget(sections, item.get("afterSection"))) {
      item.delete("afterSection");
    }
    const config = item.get("config");
    if (!(config instanceof Y.Map)) continue;
    const routes = config.get("routes");
    if (!(routes instanceof Y.Map)) continue;
    const labels = new Set(optionLabels(config));
    for (const [option, target] of [...routes.entries()]) {
      if (!labels.has(option) || !isSectionTarget(sections, target)) routes.delete(option);
    }
    if (routes.size === 0) config.delete("routes");
  }
}

/**
 * Drop rules that can no longer fire: conditions on a question that is gone
 * or no longer comes before the rule's owner (`sanitizeLogic`), then the
 * section routing that points at a section that is gone (see
 * `pruneSectionReferences`). A logic rule is rewritten only when the cleaned
 * value differs from the stored one, and is removed when nothing is left of it.
 * @param {Y.Doc} ydoc
 */
function pruneReferences(ydoc) {
  const list = questionsArray(ydoc).toArray();
  const items = list.map((item) => ({ id: item.get("id"), type: item.get("type") }));
  const variables = readVariables(formMap(ydoc).get("variables"));
  list.forEach((item, i) => {
    const logic = item.get("logic");
    if (logic instanceof Y.Map) {
      const current = readLogic(logic);
      const next = sanitizeLogic(current, items, i, variables);
      if (!next) item.delete("logic");
      else if (JSON.stringify(next) !== JSON.stringify(current)) item.set("logic", buildLogic(next));
    }
  });
  pruneSectionReferences(ydoc);
}

/** @param {Y.Doc} ydoc @param {string} title */
export function setFormTitle(ydoc, title) {
  setTextField(formMap(ydoc), "title", title);
}

/** @param {Y.Doc} ydoc @param {string} description */
export function setFormDescription(ydoc, description) {
  setTextField(formMap(ydoc), "description", description);
}

/** @param {Y.Doc} ydoc */
function variablesArray(ydoc) {
  let list = formMap(ydoc).get("variables");
  if (!(list instanceof Y.Array)) {
    list = new Y.Array();
    formMap(ydoc).set("variables", list);
  }
  return /** @type {Y.Array<Y.Map<unknown>>} */ (list);
}

/** @param {Y.Doc} ydoc @param {string} id */
function variableIndex(ydoc, id) {
  return variablesArray(ydoc)
    .toArray()
    .findIndex((item) => item instanceof Y.Map && item.get("id") === id);
}

/**
 * Add a variable at the end. An id that already exists is ignored, so a
 * replayed add changes nothing. An id that does not start with `v_` is
 * ignored too, because `cleanVariables` would drop it on the next read.
 * @param {Y.Doc} ydoc
 * @param {{ id: string, name?: string, expression?: string }} variable
 */
export function addFormVariable(ydoc, variable) {
  if (!isObject(variable) || typeof variable.id !== "string" || !variable.id.startsWith("v_")) return;
  if (variableIndex(ydoc, variable.id) >= 0) return;
  variablesArray(ydoc).push([buildVariable(variable)]);
}

/**
 * Change a variable's name or formula in place, as a text edit so two people
 * typing in the same formula merge.
 * @param {Y.Doc} ydoc
 * @param {string} id
 * @param {{ name?: string, expression?: string }} patch
 */
export function patchFormVariable(ydoc, id, patch) {
  const idx = variableIndex(ydoc, id);
  if (idx < 0) return;
  const map = variablesArray(ydoc).get(idx);
  ydoc.transact(() => {
    if (typeof patch?.name === "string") setTextField(map, "name", patch.name);
    if (typeof patch?.expression === "string") setTextField(map, "expression", patch.expression);
  });
}

/**
 * Remove a variable. Returns what was removed so the caller can offer Undo.
 * @param {Y.Doc} ydoc
 * @param {string} id
 */
export function removeFormVariable(ydoc, id) {
  const idx = variableIndex(ydoc, id);
  if (idx < 0) return null;
  const list = variablesArray(ydoc);
  const removed = readVariables(list).find((v) => v.id === id) ?? null;
  list.delete(idx, 1);
  return removed;
}

/**
 * Set a top-level form key that has no setter of its own. null or undefined
 * removes it. Keys the doc models itself
 * (title, settings, variables, questions ...) are ignored.
 * @param {Y.Doc} ydoc @param {string} key @param {unknown} value
 */
export function setFormField(ydoc, key, value) {
  if (FORM_KEYS.includes(key)) return;
  const map = formMap(ydoc);
  if (value === null || value === undefined) map.delete(key);
  else map.set(key, toY(value));
}

/** @param {Y.Doc} ydoc @param {string} key @param {unknown} value */
export function setFormSetting(ydoc, key, value) {
  let settings = formMap(ydoc).get("settings");
  if (!(settings instanceof Y.Map)) {
    settings = new Y.Map();
    formMap(ydoc).set("settings", settings);
  }
  const map = /** @type {Y.Map<unknown>} */ (settings);
  if (key === "maxResponses") {
    const n = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    map.set("maxResponses", n);
    return;
  }
  if (value == null) {
    map.delete(key);
    return;
  }
  // Known settings are stored in their canonical form, so a bad value (a
  // javascript: redirect, a fractional or text day count) never reaches the
  // shared map. Unknown keys are stored as given, the way extras are kept.
  if (SETTING_KEYS.includes(key)) map.set(key, canonicalSettings({ [key]: value })[key]);
  else map.set(key, value);
}

/**
 * Insert a plain question at `index` (end when omitted).
 * @param {Y.Doc} ydoc
 * @param {object} question plain question (id required)
 * @param {number} [index]
 */
export function addFormQuestion(ydoc, question, index) {
  const questions = questionsArray(ydoc);
  const at = typeof index === "number" ? Math.max(0, Math.min(index, questions.length)) : questions.length;
  ydoc.transact(() => {
    questions.insert(at, [buildQuestion(question)]);
    pruneReferences(ydoc);
  });
}

/**
 * Remove a question, and any skip rule that pointed at it. Returns what
 * was removed so the caller can offer Undo.
 * @param {Y.Doc} ydoc
 * @param {string} id
 * @returns {{ question: object, index: number } | null}
 */
export function removeFormQuestion(ydoc, id) {
  const idx = questionIndex(ydoc, id);
  if (idx < 0) return null;
  const questions = questionsArray(ydoc);
  const removed = readQuestion(questions.get(idx), true);
  ydoc.transact(() => {
    questions.delete(idx, 1);
    pruneReferences(ydoc);
  });
  return { question: withOptionEntries(removed), index: idx };
}

/**
 * Turn each config list and its id list back into `{id, label}` entries
 * (`optionIds` for options, `rowIds`, `columnIds`) so a copy keeps its ids.
 * @param {Record<string, any>} question
 */
function withOptionEntries(question) {
  const config = { ...(question.config || {}) };
  for (const key of LIST_KEYS) {
    if (!Array.isArray(config[key])) continue;
    const idKey = LIST_ID_KEYS[key];
    const ids = Array.isArray(config[idKey]) ? config[idKey] : [];
    config[key] = config[key].map((label, i) => ({ id: ids[i], label }));
  }
  for (const idKey of Object.values(LIST_ID_KEYS)) delete config[idKey];
  return { ...question, config };
}

/**
 * Move a question. A Yjs type can't be re-inserted once deleted, so the
 * move inserts a copy (same id, same option ids) and removes the original.
 * Skip rules that would now point forward are dropped.
 * @param {Y.Doc} ydoc
 * @param {number} from
 * @param {number} to
 */
export function moveFormQuestion(ydoc, from, to) {
  const questions = questionsArray(ydoc);
  if (from === to || from < 0 || to < 0 || from >= questions.length || to >= questions.length) return;
  const copy = withOptionEntries(readQuestion(questions.get(from), true));
  ydoc.transact(() => {
    questions.delete(from, 1);
    questions.insert(to, [buildQuestion(copy)]);
    pruneReferences(ydoc);
  });
}

/**
 * Merge a plain patch onto one question. `logic: null` clears skip logic.
 * `config` sets allowOther/min/max/url, and `config.routes` replaces the
 * whole route map (null clears it). Options have their own functions.
 * @param {Y.Doc} ydoc
 * @param {string} id
 * @param {QuestionPatch} patch
 */
export function patchFormQuestion(ydoc, id, patch) {
  const map = questionMap(ydoc, id);
  if (!map) return;
  // Section references only depend on the item's type, its afterSection
  // setting, or its option list and routes. Typing a label or hint must not
  // walk every question in the form on each keystroke.
  let prune = "type" in patch || "afterSection" in patch;
  ydoc.transact(() => {
    if ("label" in patch) setTextField(map, "label", String(patch.label ?? ""));
    if ("help" in patch) setTextField(map, "help", String(patch.help ?? ""));
    if ("imageAlt" in patch) setTextField(map, "imageAlt", String(patch.imageAlt ?? ""));
    if ("prefill" in patch) {
      const prefill = typeof patch.prefill === "string" ? patch.prefill : "";
      if (prefill) setTextField(map, "prefill", prefill);
      else map.delete("prefill");
    }
    if ("hideLabel" in patch) {
      if (patch.hideLabel === true) map.set("hideLabel", true);
      else map.delete("hideLabel");
    }
    if ("helpPosition" in patch) {
      if (patch.helpPosition === "above") map.set("helpPosition", "above");
      else map.delete("helpPosition");
    }
    if ("type" in patch) map.set("type", String(patch.type ?? "short_text"));
    if ("required" in patch) {
      if (patch.required) map.set("required", true);
      else map.delete("required");
    }
    if ("image" in patch) {
      const image = String(patch.image ?? "");
      if (image) map.set("image", image);
      else map.delete("image");
    }
    if ("width" in patch) {
      if (patch.width === "half") map.set("width", "half");
      else map.delete("width");
    }
    if ("afterSection" in patch) {
      const after = patch.afterSection;
      if (typeof after === "string" && after && after !== CONTINUE) map.set("afterSection", after);
      else map.delete("afterSection");
    }
    if ("config" in patch && isObject(patch.config)) {
      if (LIST_KEYS.some((key) => key in patch.config) || "routes" in patch.config) prune = true;
      const config = configMap(map);
      // A list key takes null to drop the list (a type change away from
      // choices), or an array of labels to replace it. See replaceList.
      for (const key of LIST_KEYS) {
        if (!(key in patch.config)) continue;
        const value = patch.config[key];
        if (value === null) config.delete(key);
        else if (Array.isArray(value)) replaceList(config, key, value);
        // Anything else is not a list and changes nothing; pruneSectionReferences
        // below still runs, so a replaced or emptied options list never leaves a route behind.
      }
      for (const row of CONFIG_SCALARS) {
        if (row.key in patch.config) setConfigScalar(config, row, patch.config[row.key]);
      }
      if ("url" in patch.config) {
        const url = patch.config.url;
        if (typeof url === "string" && url) config.set("url", url);
        else config.delete("url");
      }
      if ("routes" in patch.config) {
        const routes = buildRoutes(patch.config.routes);
        if (routes) config.set("routes", routes);
        else config.delete("routes");
      }
      // Every other option (rows, columns, shape ...) is its own
      // entry; null or undefined removes it.
      for (const [key, value] of Object.entries(patch.config)) {
        if (CONFIG_KEYS.includes(key)) continue;
        if (value === null || value === undefined) config.delete(key);
        else config.set(key, toY(value));
      }
    }
    if ("logic" in patch) {
      const logic = buildLogic(patch.logic);
      if (logic) map.set("logic", logic);
      else map.delete("logic");
    }
    // Keys with no special handling of their own. null or undefined removes
    // the key.
    for (const [key, value] of Object.entries(patch)) {
      if (QUESTION_KEYS.includes(key)) continue;
      if (value === null || value === undefined) map.delete(key);
      else map.set(key, toY(value));
    }
    if (prune) pruneSectionReferences(ydoc);
  });
}

/**
 * Point one option of a choice question at a section, or at "submit", or
 * clear the route with null. A route to a section that is gone, or for an
 * option that is not there, is dropped straight away.
 * @param {Y.Doc} ydoc
 * @param {string} questionId
 * @param {string} optionLabel
 * @param {string | null} target
 */
export function setFormRoute(ydoc, questionId, optionLabel, target) {
  const map = questionMap(ydoc, questionId);
  if (!map || !optionLabel) return;
  ydoc.transact(() => {
    const config = configMap(map);
    let routes = config.get("routes");
    if (!target) {
      if (routes instanceof Y.Map) {
        routes.delete(optionLabel);
        if (routes.size === 0) config.delete("routes");
      }
      return;
    }
    if (!(routes instanceof Y.Map)) {
      routes = new Y.Map();
      config.set("routes", routes);
    }
    /** @type {Y.Map<unknown>} */ (routes).set(optionLabel, target);
    pruneSectionReferences(ydoc);
  });
}

/** @param {Y.Map<unknown>} question */
function configMap(question) {
  let config = question.get("config");
  if (!(config instanceof Y.Map)) {
    config = new Y.Map();
    question.set("config", config);
  }
  return /** @type {Y.Map<unknown>} */ (config);
}

/**
 * The Y.Array behind one list key of a config map, made when missing.
 * @param {Y.Map<unknown>} config
 * @param {string} listKey
 */
function listArray(config, listKey) {
  let list = config.get(listKey);
  if (!(list instanceof Y.Array)) {
    list = new Y.Array();
    config.set(listKey, list);
  }
  return /** @type {Y.Array<Y.Map<unknown>>} */ (list);
}

/**
 * @param {Y.Map<unknown>} question
 * @param {"options" | "rows" | "columns"} [listKey]
 */
function questionList(question, listKey = "options") {
  return listArray(configMap(question), listKey);
}

/**
 * Replace a whole list with `labels`. An entry whose label is already in
 * the list keeps its id, wherever it moves to, so a reorder keeps every
 * option's id and a concurrent rename of that option still finds it.
 * Labels not in the list get a fresh id.
 * @param {Y.Map<unknown>} config
 * @param {string} listKey
 * @param {unknown[]} wanted
 */
function replaceList(config, listKey, wanted) {
  const list = listArray(config, listKey);
  // A whole-list write never stores a blank or repeated label: nobody can
  // pick a blank pill, and two identical ones would store the same answer.
  const seen = new Set();
  const labels = /** @type {string[]} */ (
    wanted.filter((label) => {
      if (typeof label !== "string" || !label.trim() || seen.has(label)) return false;
      seen.add(label);
      return true;
    })
  );
  const spare = list
    .toArray()
    .filter((o) => o instanceof Y.Map)
    .map((o) => ({ id: String(o.get("id") || ""), label: textOf(o.get("label")) }));
  const entries = labels.map((label) => {
    const at = spare.findIndex((item) => item.label === label);
    if (at < 0) return { label };
    const [kept] = spare.splice(at, 1);
    return { id: kept.id, label };
  });
  if (list.length) list.delete(0, list.length);
  if (entries.length) list.push(entries.map(buildOption));
}

/** @param {Y.Array<Y.Map<unknown>>} list @param {string} optionId */
function optionIndex(list, optionId) {
  return list.toArray().findIndex((o) => o instanceof Y.Map && o.get("id") === optionId);
}

/**
 * Add one item to a question's list (an option, a matrix row or a matrix
 * column); returns its id.
 * @param {Y.Doc} ydoc @param {string} questionId @param {string} label
 * @param {"options" | "rows" | "columns"} [listKey]
 */
export function addFormOption(ydoc, questionId, label, listKey = "options") {
  const map = questionMap(ydoc, questionId);
  if (!map) return "";
  const id = randomId();
  ydoc.transact(() => questionList(map, listKey).push([buildOption({ id, label })]));
  return id;
}

/**
 * Rename one item of a list. For an option, its section route moves to the
 * new label, so a renamed option keeps where it sends people. Rows and
 * columns have no routes.
 * @param {Y.Doc} ydoc @param {string} questionId @param {string} optionId @param {string} label
 * @param {"options" | "rows" | "columns"} [listKey]
 */
export function setFormOptionLabel(ydoc, questionId, optionId, label, listKey = "options") {
  const map = questionMap(ydoc, questionId);
  if (!map) return;
  const list = questionList(map, listKey);
  const idx = optionIndex(list, optionId);
  if (idx < 0) return;
  const option = list.get(idx);
  ydoc.transact(() => {
    const previous = textOf(option.get("label"));
    setTextField(option, "label", label);
    const routes = listKey === "options" ? configMap(map).get("routes") : undefined;
    // Only move onto a label that has no route yet, so typing through a
    // sibling's label never overwrites that sibling's route.
    if (previous !== label && routes instanceof Y.Map && routes.has(previous)) {
      const target = routes.get(previous);
      routes.delete(previous);
      if (label && !routes.has(label)) routes.set(label, target);
    }
    pruneSectionReferences(ydoc);
  });
}

/**
 * Remove one item of a list by its id.
 * @param {Y.Doc} ydoc @param {string} questionId @param {string} optionId
 * @param {"options" | "rows" | "columns"} [listKey]
 */
export function removeFormOption(ydoc, questionId, optionId, listKey = "options") {
  const map = questionMap(ydoc, questionId);
  if (!map) return;
  const list = questionList(map, listKey);
  const idx = optionIndex(list, optionId);
  if (idx < 0) return;
  ydoc.transact(() => {
    list.delete(idx, 1);
    pruneSectionReferences(ydoc);
  });
}

/**
 * Replace a question's list wholesale (a type change to a choice type that
 * had none yet). Labels that were already there keep their ids.
 * @param {Y.Doc} ydoc @param {string} questionId @param {string[]} labels
 * @param {"options" | "rows" | "columns"} [listKey]
 */
export function setFormOptions(ydoc, questionId, labels, listKey = "options") {
  const map = questionMap(ydoc, questionId);
  if (!map) return;
  ydoc.transact(() => {
    replaceList(configMap(map), listKey, labels);
    pruneSectionReferences(ydoc);
  });
}

/**
 * Give every question a unique, non-empty id. Answers key on the id, so two
 * questions sharing one would share every answer typed into them. Returns
 * true when anything changed.
 * @param {Y.Doc} ydoc
 * @param {() => string} newId
 */
export function repairQuestionIds(ydoc, newId) {
  // Read-only until seeded: questionsArray() would create the array and make
  // the doc look non-empty, so the file's content would never be seeded.
  const existing = formMap(ydoc).get("questions");
  if (!(existing instanceof Y.Array)) return false;
  const list = existing.toArray();
  const seen = new Set();
  const broken = [];
  for (const item of list) {
    const id = item.get("id");
    if (typeof id !== "string" || !id || seen.has(id)) broken.push(item);
    else seen.add(id);
  }
  if (!broken.length) return false;
  ydoc.transact(() => {
    for (const item of broken) {
      let id = newId();
      while (seen.has(id)) id = newId();
      seen.add(id);
      item.set("id", id);
    }
  });
  return true;
}
