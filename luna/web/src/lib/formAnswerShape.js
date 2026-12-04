/**
 * Answer checks for Luna Forms question types. This is the browser twin of the
 * daemon's answer shape rules in `luna/crates/lunad/src/api/forms.rs`: the same
 * type gets the same accept and reject decisions on both sides, so a respondent
 * sees the problem before the send and the daemon never has to refuse a
 * correct-looking answer.
 *
 * Every error is one plain sentence and never repeats the answer. An absent
 * answer (null, undefined, blank text or an empty list) passes here; whether
 * the question must be answered is `isAnswered` in `questionTypes.js`.
 */

/** Characters a mask slot accepts, keyed by the mask character. */
const SLOT_ACCEPTS = new Map([
  ["9", /^[0-9]$/u],
  ["a", /^\p{L}$/u],
  ["*", /^[\p{L}0-9]$/u],
]);

/** Regex source each mask slot becomes in `maskRegex`. */
const SLOT_PATTERN = new Map([
  ["9", "[0-9]"],
  ["a", "\\p{L}"],
  ["*", "[\\p{L}0-9]"],
]);

/** A sample character for each slot, used in the format hint. */
const SLOT_SAMPLE = new Map([
  ["9", "0"],
  ["a", "A"],
  ["*", "A"],
]);

const PHONE_CHARS = /^[0-9 +\-().]+$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SIGNATURE_EXT = ".png";
const BARCODE_MAX = 512;
const PHONE_MIN = 5;
const PHONE_MAX = 20;

const MESSAGES = {
  shape: "Answer this question in the form it asks for.",
  phoneChars: "Use only digits, spaces, and the symbols + - ( ) . in a phone number.",
  phoneLength: `Enter a phone number between ${PHONE_MIN} and ${PHONE_MAX} characters.`,
  url: "Enter a valid web address starting with http:// or https://.",
  bool: "Answer yes or no.",
  time: "Enter a time in 24-hour form, like 09:30 or 18:05.",
  date: "Enter a date like 2026-03-14.",
  noPast: "Pick today or a later date.",
  noFuture: "Pick today or an earlier date.",
  rangeMissing: "Enter both a start date and an end date.",
  rangeOrder: "The end date must be the same as or after the start date.",
  matrixRows: "Answer each row once, and only the rows this question lists.",
  matrixColumn: "Pick one of the listed columns for each row.",
  ranking: "Put every option in order, once each.",
  duplicateFile: "Each file can be attached only once.",
  signature: "The signature must be a PNG image.",
  barcodeLength: `Enter a barcode between 1 and ${BARCODE_MAX} characters.`,
};

/**
 * A list the builder writes (matrix rows and columns, ranking options) the way
 * the respondent sees it: blank labels dropped and repeats kept once, in
 * order. lunad's `config_list` in `forms/shape.rs` does the same.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
export function cleanList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.filter((label) => {
    if (typeof label !== "string" || label.trim() === "" || seen.has(label)) return false;
    seen.add(label);
    return true;
  });
}

/**
 * Is this a web address lunad takes? Surrounding spaces are ignored and the
 * scheme may be in any case. Mirrors `url_ok` in `forms/shape.rs`.
 *
 * @param {string} value
 */
export function urlOk(value) {
  const text = value.trim();
  const scheme = /^https?:\/\//i.exec(text);
  if (!scheme || /[\s\p{Cc}]/u.test(text)) return false;
  const authority = text.slice(scheme[0].length).split(/[/?#]/)[0];
  let host = authority.slice(authority.lastIndexOf("@") + 1);
  const colon = host.lastIndexOf(":");
  if (colon >= 0 && /^[0-9]*$/.test(host.slice(colon + 1))) host = host.slice(0, colon);
  return host !== "";
}

/** Counts characters as people do: an emoji or accented letter is one. */
function charCount(value) {
  return Array.from(String(value)).length;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Absent answers pass; required gating happens in `isAnswered`. */
function isAbsent(value) {
  if (value == null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** Escape one literal mask character for a RegExp source. */
function escapeLiteral(ch) {
  return ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/**
 * A regex that matches a whole value against a mask. `9` is a digit, `a` is a
 * letter, `*` is a letter or digit, and any other character must appear
 * exactly as written. Returns null when there is no mask.
 *
 * @param {string | null | undefined} mask
 * @returns {RegExp | null}
 */
export function maskRegex(mask) {
  if (typeof mask !== "string" || mask === "") return null;
  const body = Array.from(mask, (ch) => SLOT_PATTERN.get(ch) ?? escapeLiteral(ch)).join("");
  return new RegExp(`^${body}$`, "u");
}

/**
 * Format typed or pasted text into a mask as the respondent types. Characters
 * that fit a slot fill it in order, and the literal characters between slots
 * appear by themselves. Characters that fit nothing are dropped. With no mask,
 * the text comes back unchanged.
 *
 * @param {unknown} value
 * @param {string | null | undefined} mask
 * @returns {string}
 */
export function applyMask(value, mask) {
  const raw = Array.from(String(value ?? ""));
  if (typeof mask !== "string" || mask === "") return raw.join("");
  const slots = Array.from(mask);
  let out = "";
  let r = 0;
  for (const slot of slots) {
    const accepts = SLOT_ACCEPTS.get(slot);
    if (accepts) {
      while (r < raw.length && !accepts.test(raw[r])) r += 1;
      if (r >= raw.length) break;
      out += raw[r];
      r += 1;
    } else {
      if (r >= raw.length) break;
      out += slot;
      if (raw[r] === slot) r += 1;
    }
  }
  return out;
}

/** The mask with each slot shown as a sample character, for the error hint. */
function maskSample(mask) {
  return Array.from(mask, (ch) => SLOT_SAMPLE.get(ch) ?? ch).join("");
}

/** Length and mask checks shared by every text-like type. */
function checkLengthAndMask(text, config) {
  const max = config.maxLength;
  if (isFiniteNumber(max) && max > 0 && charCount(text) > max) {
    return `Keep it to ${max} characters or fewer.`;
  }
  const regex = maskRegex(config.mask);
  if (regex && !regex.test(text)) {
    return `Enter it in this format: ${maskSample(config.mask)}.`;
  }
  return null;
}

/** Wrap a text rule so it first insists on a string, then runs length and mask. */
function textRule(check) {
  return (value, config) => {
    if (typeof value !== "string") return MESSAGES.shape;
    const error = check ? check(value) : null;
    return error || checkLengthAndMask(value, config);
  };
}

/** `YYYY-MM-DD` that names a real calendar day, or null. */
function parseDay(value) {
  if (typeof value !== "string") return null;
  const match = DATE_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return value;
}

/** Today's date on the device's clock, as `YYYY-MM-DD`. */
function localToday() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Each type's rule: `(value, config) => error string | null`. */
const RULES = {
  short_text: textRule(null),

  long_text: textRule(null),

  password: textRule(null),

  phone: textRule((text) => {
    if (!PHONE_CHARS.test(text)) return MESSAGES.phoneChars;
    const count = charCount(text);
    if (count < PHONE_MIN || count > PHONE_MAX) return MESSAGES.phoneLength;
    return null;
  }),

  url: textRule((text) => (urlOk(text) ? null : MESSAGES.url)),

  barcode: textRule((text) => {
    const count = charCount(text);
    if (count < 1 || count > BARCODE_MAX) return MESSAGES.barcodeLength;
    return null;
  }),

  agree: (value) => (typeof value === "boolean" ? null : MESSAGES.bool),

  toggle: (value) => (typeof value === "boolean" ? null : MESSAGES.bool),

  rating: (value, config) => {
    const max = config.max || 5;
    if (!Number.isInteger(value) || value < 1 || value > max) {
      return `Pick a rating from 1 to ${max}.`;
    }
    return null;
  },

  scale: (value, config) => {
    const min = isFiniteNumber(config.min) ? config.min : 1;
    const max = isFiniteNumber(config.max) ? config.max : 5;
    if (!Number.isInteger(value) || value < min || value > max) {
      return `Pick a whole number from ${min} to ${max}.`;
    }
    return null;
  },

  slider: (value, config) => {
    const min = isFiniteNumber(config.min) ? config.min : 0;
    const max = isFiniteNumber(config.max) ? config.max : 100;
    if (!isFiniteNumber(value) || value < min || value > max) {
      return `Pick a number from ${min} to ${max}.`;
    }
    const step = config.step;
    if (isFiniteNumber(step) && step > 0) {
      const steps = (value - min) / step;
      if (Math.abs(steps - Math.round(steps)) > 1e-9) {
        return `Pick a number that moves in steps of ${step} from ${min}.`;
      }
    }
    return null;
  },

  time: (value) => (typeof value === "string" && TIME_PATTERN.test(value) ? null : MESSAGES.time),

  date: (value, config) => {
    // A question with a time also takes `YYYY-MM-DDTHH:MM`; the window looks at the day only.
    let dayText = value;
    let time = null;
    if (config.includeTime === true && typeof value === "string" && value.includes("T")) {
      const at = value.indexOf("T");
      dayText = value.slice(0, at);
      time = value.slice(at + 1);
    }
    const day = parseDay(dayText);
    if (!day) return MESSAGES.date;
    if (time !== null && !TIME_PATTERN.test(time)) return MESSAGES.time;
    const today = localToday();
    if (config.noPast === true && day < today) return MESSAGES.noPast;
    if (config.noFuture === true && day > today) return MESSAGES.noFuture;
    return null;
  },

  date_range: (value) => {
    if (!isPlainObject(value)) return MESSAGES.shape;
    const start = parseDay(value.start);
    const end = parseDay(value.end);
    if (!start || !end) return MESSAGES.rangeMissing;
    if (start > end) return MESSAGES.rangeOrder;
    return null;
  },

  matrix: (value, config) => {
    if (!isPlainObject(value)) return MESSAGES.shape;
    const rows = new Set(cleanList(config.rows));
    const columns = cleanList(config.columns);
    const keys = Object.keys(value);
    if (keys.length !== rows.size || keys.some((key) => !rows.has(key))) return MESSAGES.matrixRows;
    for (const key of keys) {
      const picked = value[key];
      if (typeof picked !== "string" || !columns.includes(picked)) return MESSAGES.matrixColumn;
    }
    return null;
  },

  ranking: (value, config) => {
    if (!Array.isArray(value)) return MESSAGES.shape;
    const options = cleanList(config.options);
    if (value.length !== options.length) return MESSAGES.ranking;
    // `options` has no repeats, so each pick must be a listed option used once.
    const remaining = new Set(options);
    for (const item of value) {
      if (!remaining.delete(item)) return MESSAGES.ranking;
    }
    return null;
  },

  multi_file: (value, config) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return MESSAGES.shape;
    const max = config.maxFiles;
    if (isFiniteNumber(max) && value.length > max) return `Attach no more than ${max} files.`;
    if (new Set(value).size !== value.length) return MESSAGES.duplicateFile;
    return null;
  },

  signature: (value) => {
    if (typeof value !== "string" || !value.endsWith(SIGNATURE_EXT)) return MESSAGES.signature;
    return null;
  },
};

/**
 * Check one answer against its question. Returns null when the answer is fine,
 * or one plain sentence saying what to change. Types without a rule here (and
 * absent answers) pass.
 *
 * @param {{ type?: string, config?: Record<string, unknown> } | null | undefined} question
 * @param {unknown} value
 * @returns {string | null}
 */
export function checkAnswer(question, value) {
  const type = question?.type;
  if (typeof type !== "string" || !Object.hasOwn(RULES, type)) return null;
  const rule = RULES[type];
  if (isAbsent(value)) return null;
  return rule(value, question?.config || {});
}
