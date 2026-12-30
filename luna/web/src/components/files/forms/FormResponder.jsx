import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useSearchParams } from "react-router-dom";
import { AnimatePresence, MotionConfig, motion as Motion } from "motion/react";
import { ArrowLeft, CheckCircle2, Pencil, RotateCcw, Send, Upload, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SlideCollapse from "@libreloom/ui/components/common/SlideCollapse.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { apiErrorMessage, withCsrfHeaders } from "../../../lib/api.js";
import { useTimeFormat } from "../../../hooks/useTimeFormat.jsx";
import { cleanRedirectUrl, newEditToken } from "../../../lib/formDocument.js";
import { clearDraft, draftKey, formFingerprint, loadDraft, saveDraft } from "../../../lib/formDraft.js";
import { computeFlowState, isLayoutType } from "../../../lib/formFlow.js";
import { prefillFromSearch } from "../../../lib/formPrefill.js";
import { evaluateFormula, evaluateVariables, interpolate, parseFormula } from "../../../lib/formFormula.js";
import { buildPages, nextPageIndex } from "../../../lib/formRouting.js";
import { checkAnswer } from "../../../lib/formAnswerShape.js";
import { isValidAmountMinor } from "../../../lib/formCurrency.js";
import { LayoutBlock, PageNav, PageProgress, SectionHeader } from "./ResponderBlocks.jsx";
import PaymentInput from "./inputs/PaymentInput.jsx";
import { allowedFileKinds } from "./inputs/fileKinds.js";
import {
  MAX_UPLOAD_BYTES,
  answerOptions,
  formatAnswer,
  isAllowedUploadName,
  incompleteAnswerMessage,
  isAnswered,
  isEmailAddress,
  isGeneratedType,
  DEFAULT_THANK_YOU,
} from "./questionTypes.js";
import { AgreeInput, MatrixInput, RankingInput, ToggleInput } from "./inputs/ChoiceInputs.jsx";
import { BarcodeInput, MultiFileInput, SignatureInput } from "./inputs/CaptureInputs.jsx";
import { RatingInput, ScaleInput, SliderInput } from "./inputs/ScaleInputs.jsx";
import { LongTextAnswer, TextAnswer } from "./inputs/TextInputs.jsx";
import { DateAnswer, DateRangeAnswer, TimeAnswer } from "./inputs/WhenInputs.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { shakeElement } from "@libreloom/ui/utils/shake.js";
import {
  FORM_RESIZE,
  FORM_SPRING,
  FORM_STAGE,
} from "./formMotion.js";

const COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // a year

/** Stable empty values so memoized work and child props do not change every render. */
const NO_VARIABLES = {};
const NO_PAYMENT_LABELS = {};

/** Types whose option list can be shown in a random order. */
const SHUFFLED_TYPES = new Set(["choice", "multi_choice", "dropdown", "ranking"]);
/** Types answered in a one-line text box, which take a prefilled text as is. */
const PREFILL_TEXT_TYPES = new Set(["short_text", "long_text", "email", "phone", "url"]);
/** Types answered with a number, which take a prefilled number. */
const PREFILL_NUMBER_TYPES = new Set(["number", "rating", "scale", "slider"]);

/**
 * Today's date in the browser's own time zone, as a date input stores it.
 * @param {Date} [now]
 */
function localToday(now = new Date()) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A prefill written as a formula (it starts with =) is run once, against no
 * answers, when a fresh response starts. A broken formula or a blank result
 * starts the question empty.
 * @param {string} src the formula after the leading =
 * @param {Record<string, number | string | boolean>} variableValues
 * @returns {unknown}
 */
function formulaPrefill(src, variableValues) {
  const parsed = parseFormula(src);
  if (!parsed.ok) return undefined;
  const value = evaluateFormula(parsed.ast, { answers: {}, variables: variableValues, today: localToday() });
  return value === "" ? undefined : value;
}

/**
 * The answer a question starts with, from its own prefill setting, or
 * `undefined` when it sets none. A choice prefill must name one of the
 * question's options, or it is ignored. Layout blocks, uuid and auto number
 * questions never start with an answer.
 * @param {FormQuestion} question
 * @param {Record<string, number | string | boolean>} [variableValues] the variables as a fresh response sees them
 * @returns {unknown}
 */
function questionPrefill(question, variableValues = {}) {
  if (!question || typeof question !== "object") return undefined;
  if (isGeneratedType(question.type) || isLayoutType(question.type)) return undefined;
  const config = question.config || {};
  let text = typeof question.prefill === "string" ? question.prefill.trim() : "";
  const type = question.type ?? "";
  // A formula result is turned into text and then held to the same rules as a typed prefill,
  // so a number on a text question, or a value that is not one of the options, never leaks through.
  const fromFormula = text.startsWith("=");
  if (fromFormula) {
    const value = formulaPrefill(text.slice(1), variableValues);
    text = value === undefined || value === null ? "" : String(value).trim();
  }
  if (type === "date") {
    if (!fromFormula && config.prefillToday === true) {
      if (config.includeTime === true) {
        const now = new Date();
        const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
        return `${localToday(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
      }
      return localToday();
    }
    return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(text) ? text : undefined;
  }
  if (type === "time") return /^\d{2}:\d{2}$/.test(text) ? text : undefined;
  if (PREFILL_TEXT_TYPES.has(type)) return text === "" ? undefined : text;
  if (PREFILL_NUMBER_TYPES.has(type)) {
    if (text === "") return undefined;
    const number = Number(text);
    return Number.isFinite(number) ? number : undefined;
  }
  if (type === "choice" || type === "dropdown" || type === "multi_choice" || type === "yes_no") {
    const option = answerOptions(question).find((o) => o === text);
    if (option === undefined) return undefined;
    if (type === "yes_no") return option === "Yes" ? "yes" : "no";
    return type === "multi_choice" ? [option] : option;
  }
  return undefined;
}

/**
 * Every starting answer the questions' own prefill settings give, keyed by question id.
 * @param {FormQuestion[]} list
 * @param {Record<string, number | string | boolean>} [variableValues]
 * @returns {Record<string, unknown>}
 */
function questionPrefills(list, variableValues = {}) {
  /** @type {Record<string, unknown>} */
  const answers = {};
  for (const question of list) {
    const value = questionPrefill(question, variableValues);
    if (value !== undefined && question.id) answers[question.id] = value;
  }
  return answers;
}

/**
 * A new array holding the items in random order (Fisher-Yates).
 * @template T
 * @param {T[]} items
 * @returns {T[]}
 */
function shuffledCopy(items) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Copies of the shuffled questions with their options in a random order, keyed
 * by question id. Only the order changes: an answer still stores the option text.
 * @param {FormQuestion[]} list
 * @returns {Map<string, FormQuestion>}
 */
function shuffledQuestions(list) {
  /** @type {Map<string, FormQuestion>} */
  const map = new Map();
  for (const question of list) {
    if (!question || !SHUFFLED_TYPES.has(question.type ?? "") || question.config?.shuffle !== true) continue;
    if (!question.id) continue;
    map.set(question.id, {
      ...question,
      config: { ...question.config, options: shuffledCopy(answerOptions(question)) },
    });
  }
  return map;
}

/** @typedef {import("./questionTypes.js").FormQuestion} FormQuestion */

/**
 * A response this browser kept for later editing. Only the fields the
 * responder reads and writes — `answers` is keyed by question id. `at` is
 * optional because a record stored by an older Luna may not carry one;
 * `formatSentAt` already falls back to "earlier" (shown as "Sent earlier").
 * @typedef {{ id: string, edit_token?: string, at?: number, answers: Record<string, unknown> }} StoredResponse
 */

function cookieName(kind, token) {
  return `lunaform_${kind}_${token}`;
}

function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return "";
}

function writeCookie(name, value) {
  document.cookie = `${name}=${encodeURIComponent(value)}; max-age=${COOKIE_MAX_AGE}; path=/; samesite=lax`;
}

function storageName(token) {
  return `lunaform_responses_${token}`;
}

/** Where this browser remembers the payment it started for a form, so a reload never asks for a second charge. */
function paymentStorageName(token) {
  return `lunaform_payments_${token}`;
}

const PAYMENT_SESSION_KEY = "lunaform_payment_session";
let fallbackPaymentSession = "";

/** One tab's payment session. A reload keeps it; a new tab does not. */
function paymentSession() {
  try {
    let id = sessionStorage.getItem(PAYMENT_SESSION_KEY);
    if (!id) {
      id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
      sessionStorage.setItem(PAYMENT_SESSION_KEY, id);
    }
    return id;
  } catch {
    if (!fallbackPaymentSession) {
      fallbackPaymentSession =
        globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
    }
    return fallbackPaymentSession;
  }
}

/**
 * Use the session named by a Stripe return URL. A redirect payment that came
 * back in a fresh tab must still find the intent it saved.
 * @param {string} id
 */
function adoptPaymentSession(id) {
  if (!id) return;
  fallbackPaymentSession = id;
  try {
    sessionStorage.setItem(PAYMENT_SESSION_KEY, id);
  } catch {
    // the in-memory fallback above covers this page
  }
}

/**
 * The payments this browser started on one form, by question id.
 * `paid` is true once Stripe said it went through; `amount` is the price shown at that moment.
 * Entries from another tab or another person are ignored: an unsent paid
 * intent must not become the next person's answer.
 * @param {string} token
 * @returns {Record<string, { intentId: string, paid: boolean, amount: string, session: string }>}
 */
function readPayments(token) {
  try {
    const parsed = JSON.parse(localStorage.getItem(paymentStorageName(token)) || "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const session = paymentSession();
    /** @type {Record<string, { intentId: string, paid: boolean, amount: string, session: string }>} */
    const out = {};
    for (const [id, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === "object" &&
        typeof v.intentId === "string" &&
        v.intentId &&
        v.session === session
      ) {
        out[id] = {
          intentId: v.intentId,
          paid: v.paid === true,
          amount: typeof v.amount === "string" ? v.amount : "",
          session,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePayments(token, payments) {
  try {
    if (Object.keys(payments).length === 0) localStorage.removeItem(paymentStorageName(token));
    else localStorage.setItem(paymentStorageName(token), JSON.stringify(payments));
  } catch {
    // private browsing etc: a reload then asks for the payment again, and lunad hands the same one back
  }
}

/** Kept responses per form — the list also feeds the edit picker, not a log. */
const MAX_STORED_RESPONSES = 50;

/**
 * Every response this device has sent to this form, oldest first:
 * `{id, edit_token?, at, answers}` — `edit_token` only exists when the form
 * allowed changes at send time. This is the source of truth for "answered";
 * the `done` cookie is only a second layer for the responseLimit gate.
 * @param {string} token
 * @returns {StoredResponse[]}
 */
function readStoredResponses(token) {
  try {
    const raw = localStorage.getItem(storageName(token));
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      return /** @type {StoredResponse[]} */ (parsed.filter(
        (r) =>
          r &&
          typeof r === "object" &&
          typeof r.id === "string" &&
          r.answers &&
          typeof r.answers === "object",
      ));
    }
  } catch {
    // private browsing etc — treat as fresh
  }
  return [];
}

/**
 * Upsert one response record by id, oldest first; returns the new array (null if storage failed).
 * @param {string} token
 * @param {StoredResponse} entry
 * @returns {StoredResponse[] | null}
 */
function saveStoredResponse(token, entry) {
  try {
    const next = readStoredResponses(token).filter((r) => r.id !== entry.id);
    next.push(entry);
    const kept = next.slice(-MAX_STORED_RESPONSES);
    localStorage.setItem(storageName(token), JSON.stringify(kept));
    return kept;
  } catch {
    // private browsing etc — the copyable edit link still works without it
    return null;
  }
}

/**
 * Put a share password on a request without assuming it is Latin-1. `fetch`
 * rejects a raw header value outside that range, so the bytes go through
 * base64, the same way the file source sends it.
 * @param {Record<string, string>} headers
 * @param {string} [password]
 */
function setSharePassword(headers, password) {
  if (!password) return;
  const bytes = new TextEncoder().encode(password);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  headers["X-Share-Password-Utf8"] = btoa(binary);
}

/**
 * Starts a Stripe payment for this respond link. The answers go along so lunad
 * can work out a formula amount itself; the amount on screen is only an estimate.
 * @param {string} token
 * @param {Record<string, unknown>} answers
 * @param {string} [sharePassword]
 * @param {string} [intentId] a payment this browser already started; lunad hands it back when it still fits
 * @param {string} [version] the frozen form this browser loaded
 * @returns {Promise<{ id?: string, paid?: boolean, client_secret: string, publishable_key: string, amount_label?: string }>}
 */
async function createPaymentIntent(
  token,
  answers,
  sharePassword = "",
  intentId = "",
  version = "",
) {
  const headers = withCsrfHeaders("POST", {
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  setSharePassword(headers, sharePassword);
  const body = { answers, payment_session: paymentSession() };
  if (intentId) body.intent_id = intentId;
  if (version) body.form_version = version;
  const res = await fetch(`/s/${encodeURIComponent(token)}/payment-intent`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.client_secret) {
    throw new Error((data && data.error) || "Luna could not start the payment. Try again.");
  }
  return data;
}

/**
 * The amount a payment question shows before Stripe is opened, formatted in the
 * question's currency. A formula is worked out here from the answers as they
 * stand; "" when no amount can be shown.
 * @param {FormQuestion} question
 * @param {Record<string, unknown>} answers
 * @param {Record<string, number | string | boolean>} variableValues
 * @returns {string}
 */
function paymentAmountLabel(question, answers, variableValues) {
  const config = question.config || {};
  const code = typeof config.currency === "string" ? config.currency.trim() : "";
  if (!code) return "";
  const formula = config.amountMode === "formula";
  /** @type {unknown} */
  let value = null;
  if (formula) {
    const src = typeof config.amountFormula === "string" ? config.amountFormula.trim().replace(/^=/, "") : "";
    const parsed = src ? parseFormula(src) : null;
    if (!parsed?.ok) return "";
    value = evaluateFormula(parsed.ast, { answers, variables: variableValues, today: localToday() });
  } else {
    value = config.amountMinor;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  try {
    const format = new Intl.NumberFormat(undefined, { style: "currency", currency: code });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    if (formula) {
      // The server reads a formula result as whole currency units and scales
      // it to minor units for Stripe. The button must show the same whole
      // amount, not divide it a second time.
      const minor = Math.round(value * 10 ** digits);
      return isValidAmountMinor(minor) ? format.format(value) : "";
    }
    return isValidAmountMinor(value) ? format.format(value / 10 ** digits) : "";
  } catch {
    return "";
  }
}

/** A date and time for the picker, or a plain fallback for old records. */
function formatSentAt(at, formatDateTime) {
  const when = new Date(at);
  return at && !Number.isNaN(when.getTime())
    ? formatDateTime(when)
    : "earlier";
}

/**
 * The logic state of one item for this render. An item the logic did not
 * reach keeps its own required flag and stays visible and enabled.
 * @param {Map<string, { visible: boolean, required: boolean, enabled: boolean }>} states
 * @param {FormQuestion} item
 */
function stateOf(states, item) {
  return states.get(item.id) ?? { visible: true, required: item.required === true, enabled: true };
}

/**
 * The answer a question counts as right now. A switch always sits on or off,
 * so until the person touches it, it is off (false) and is sent that way.
 * @param {FormQuestion} question
 * @param {Record<string, unknown>} answers
 */
function answerFor(question, answers) {
  const value = answers[question.id];
  if (question.type === "toggle") return typeof value === "boolean" ? value : false;
  return value;
}

/** A trimmed text setting, or "" when it is missing or not text. */
function settingText(settings, key) {
  const value = settings?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The same message for the same questions, in any order. An invalid submit
 * finds the same errors each time it is pressed, and re-committing an equal
 * object would re-render the whole page (and its layout projection) for
 * nothing.
 * @param {Record<string, string>} before
 * @param {Record<string, string>} after
 */
function sameErrors(before, after) {
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length) return false;
  return keys.every((key) => before[key] === after[key]);
}

/** How long the thank-you shows before a redirect, so it can be read. */
const REDIRECT_DELAY_MS = 1500;

/** How long typing pauses before a draft is written to this browser. */
const DRAFT_DELAY_MS = 600;

/** How long the "Draft saved on this device" pill stays after each save. */
const DRAFT_SAVED_NOTICE_MS = 2000;

/**
 * True when the person has entered at least one real answer: a prefilled or
 * restored answer counts too, but an empty text box, an empty list or a blank
 * date range does not.
 * @param {Record<string, unknown>} answers
 */
function hasEnteredAnswer(answers) {
  return Object.values(answers).some((value) => {
    if (value === "" || value == null) return false;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });
}

/**
 * "Coming?: Yes" — the first answered question, so entries are tellable apart.
 * @param {StoredResponse} entry
 * @param {FormQuestion[]} questions
 */
function responsePreview(entry, questions) {
  for (const q of questions) {
    const value = entry.answers ? entry.answers[q.id] : undefined;
    if (isAnswered(q, value)) {
      return `${q.label || "Untitled question"}: ${formatAnswer(q, value)}`;
    }
  }
  return "No answers saved";
}

/**
 * The page someone fills in. It is the same page the editor is looking at:
 * title, description, every question that applies, then send. Skip rules
 * hide questions as answers change. There is no separate review step.
 *
 * "One answer per browser" is a reminder stored in this browser, not a lock.
 *
 * @param {{
 *   token: string,
 *   form: { title?: string, description?: string, questions?: object[], settings?: object },
 *   sharePassword?: string,
 *   version?: string,
 *   accepting?: boolean,
 *   full?: boolean,
 *   closedMessage?: string,
 * }} props
 */
export default function FormResponder(props) {
  return (
    <MotionConfig reducedMotion="user" transition={FORM_SPRING}>
      <Responder {...props} />
    </MotionConfig>
  );
}

FormResponder.propTypes = {
  token: PropTypes.string.isRequired,
  form: PropTypes.object.isRequired,
  sharePassword: PropTypes.string,
  version: PropTypes.string,
  accepting: PropTypes.bool,
  full: PropTypes.bool,
  closedMessage: PropTypes.string,
};

function Responder({
  token,
  form,
  sharePassword = "",
  version = "",
  accepting = true,
  full = false,
  closedMessage = "",
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  // An auto number or unique ID is made up by Luna when the response is saved, so the form never shows it.
  const questions = useMemo(
    () => (Array.isArray(form?.questions) ? form.questions.filter((q) => !isGeneratedType(q?.type)) : []),
    [form],
  );
  // Entries that are not objects with a string id (a hand-edited or old file) are dropped, as lunad does.
  const variables = useMemo(
    () =>
      Array.isArray(form?.variables)
        ? form.variables.filter((v) => v && typeof v === "object" && typeof v.id === "string")
        : [],
    [form],
  );
  // The option order each shuffled question shows, drawn once when the page mounts and kept for the whole visit.
  const displayRef = useRef(/** @type {Map<string, FormQuestion> | null} */ (null));
  if (displayRef.current === null) displayRef.current = shuffledQuestions(questions);
  const displayFor = (/** @type {FormQuestion} */ question) => displayRef.current?.get(question.id) ?? question;
  const settings = form?.settings || {};
  const allowEdits = settings.allowEdits !== false;
  const limitOne = settings.responseLimit === "one";
  const thankYou = typeof settings.thankYou === "string" && settings.thankYou.trim()
    ? settings.thankYou.trim()
    : DEFAULT_THANK_YOU;
  const submitText = settingText(settings, "submitText");
  const redirectUrl = cleanRedirectUrl(settings.redirectUrl);
  const allowRefill = settings.allowRefill === true;
  const refillText = settingText(settings, "refillText");
  const prefillFromUrl = settings.prefillFromUrl === true;
  const autoSave = settings.autoSave !== false;
  const draftStorageKey = useMemo(
    () => draftKey(token, formFingerprint(questions)),
    [token, questions],
  );

  const urlEdit = (searchParams.get("edit") || searchParams.get("edit_token") || "").trim();
  const paymentReturn = searchParams.get("payment_return") === "1";
  // Captured before the scrub effect strips it — the token is a secret and
  // shouldn't linger in the address bar or history (same as setup's ?token=).
  const [editLinkToken] = useState(urlEdit);
  const [storedResponses, setStoredResponses] = useState(() => readStoredResponses(token));
  const [remembered] = useState(
    () => readCookie(cookieName("done", token)) === "1" || storedResponses.length > 0,
  );
  /** The answers a fresh response starts with: each question's own prefill, then link prefill on top when the form allows it. */
  function freshAnswers() {
    const first = questionPrefills(questions, evaluateVariables(variables, {}, localToday()));
    if (prefillFromUrl) {
      const fromLink = prefillFromSearch(searchParams.toString(), questions);
      for (const [id, value] of Object.entries(fromLink)) {
        if (value !== "" && value != null) first[id] = value;
      }
    }
    return first;
  }
  // Where a fresh visit starts: the fresh answers above, then this browser's own
  // saved draft on top (only when autosave is on). The draft wins because it is
  // the person's own typing. A restored draft keeps its answers but starts on
  // the first page: Back has no trail of earlier pages to follow after a reload.
  const [startState] = useState(() => {
    if (editLinkToken) return { answers: /** @type {Record<string, unknown>} */ ({}), restored: false };
    let first = freshAnswers();
    let restored = false;
    if (autoSave) {
      const draft = loadDraft(draftStorageKey);
      if (draft) {
        first = { ...first, ...draft.answers };
        restored = Object.keys(draft.answers).length > 0;
      }
    }
    return { answers: first, restored };
  });
  const [answers, setAnswers] = useState(startState.answers);
  /** True when this visit began from a restored draft, so Start over is offered. */
  const [draftRestored, setDraftRestored] = useState(startState.restored);
  /** Counts the person's own answer changes this visit; a draft is written only after one. */
  const [draftEdits, setDraftEdits] = useState(0);
  /** Counts each draft save; 0 hides the "Draft saved on this device" pill. */
  const [draftSaved, setDraftSaved] = useState(0);
  /** The page the person is on, and the pages they came from, so Back returns to the page they actually saw. */
  const [pageIndex, setPageIndex] = useState(0);
  const [history, setHistory] = useState(/** @type {number[]} */ ([]));
  const [editToken, setEditToken] = useState("");
  const [responseId, setResponseId] = useState("");
  const [isEdit, setIsEdit] = useState(false);
  /** Bumps whenever a different response is opened, so every field starts clean. */
  const [session, setSession] = useState(0);
  const [checkingEdit, setCheckingEdit] = useState(Boolean(editLinkToken));
  const [editNotice, setEditNotice] = useState("");
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [submitting, setSubmitting] = useState(false);
  const [uploadsInFlight, setUploadsInFlight] = useState(0);
  const [submitError, setSubmitError] = useState("");
  /** "form" while filling in; "done" for the sent / answered-before screen. */
  const [stage, setStage] = useState(
    /** @type {"form" | "done" | "picking"} */ (!editLinkToken && storedResponses.length > 0 ? "done" : !editLinkToken && limitOne && remembered ? "done" : "form"),
  );
  /** True only for the screen right after a send — a return visit uses the older headings. */
  const [justSent, setJustSent] = useState(false);
  /** Where the done screen sends the person next. Set only by a fresh send, never by an edit. */
  const [redirectTarget, setRedirectTarget] = useState("");

  // Variables are formulas over the answers. Their values fill {{name}} in text, and they are never sent as answers.
  const variableValues = useMemo(
    () => (variables.length === 0 ? NO_VARIABLES : evaluateVariables(variables, answers, localToday())),
    [variables, answers],
  );
  const textValues = useMemo(
    () => (variables.length === 0 ? answers : { ...answers, ...variableValues }),
    [variables, answers, variableValues],
  );
  const nameToId = useMemo(() => {
    /** @type {Record<string, string>} */
    const map = {};
    for (const v of variables) {
      const name = typeof v?.name === "string" ? v.name.trim() : "";
      if (name && typeof v.id === "string") map[name] = v.id;
    }
    return map;
  }, [variables]);
  /** Fills each {{name}} in a piece of text with the answers and variables as they stand now. */
  const fill = (/** @type {unknown} */ text) => interpolate(typeof text === "string" ? text : "", textValues, nameToId);
  /** A layout block with its label and help text filled in. */
  const blockFor = (/** @type {FormQuestion} */ question) => ({ ...question, label: fill(question.label), help: fill(question.help) });
  // Every page of the form, one per section, in order (a hidden page stays in the list).
  const pages = useMemo(() => buildPages(questions), [questions]);
  // Every item's state for these answers: its own logic plus section routing. An item that is hidden, or on a page the answers route past, is left out of `shown`. The same call also gives the reachable pages, so pages and variables are only worked out once.
  const flowState = useMemo(
    () => computeFlowState(questions, answers, undefined, variables, variableValues, pages),
    [questions, answers, variables, variableValues, pages],
  );
  const states = flowState.flow;
  const shown = useMemo(() => questions.filter((q) => stateOf(states, q).visible), [questions, states]);
  const order = useMemo(() => JSON.stringify(shown.map((question) => question.id)), [shown]);
  // The question blocks are only measured and projected when the questions
  // themselves change order or appear. An error is not one of those changes:
  // its row opens by itself (see QuestionField), which moves the column in
  // layout, so projecting every block as well would animate the same change a
  // second time and cost the invalid submit most of its frame budget.
  const layoutRevision = order;
  // The pages these answers let the person reach. Page 0 can be empty when a form opens with a section, so the person starts on the first reachable page.
  const reachable = flowState.reachable;
  const reachableList = useMemo(() => [...reachable].sort((a, b) => a - b), [reachable]);
  const page = (reachable.has(pageIndex) || reachableList.length === 0) ? pageIndex : reachableList[0];
  const nextTarget = nextPageIndex(pages, page, answers, states);
  const isLast = nextTarget === "submit";
  const progressCurrent = Math.max(1, reachableList.filter((i) => i <= page).length);
  const progressTotal = Math.max(1, reachableList.length);
  const pageSection = pages[page]?.section ?? null;
  const pageItems = useMemo(
    () => (pages[page]?.items ?? []).filter((q) => stateOf(states, q).visible),
    [pages, page, states],
  );
  // Send waits on the last page until every payment shown on it has been paid.
  // PageNav only reads its `submitting` prop to disable Submit, so passing payDue there holds Submit too.
  // A visible, enabled payment is always required, matching the server. The
  // builder's Required toggle does not make a payment optional. An edit never
  // pays again.
  const payDue = !isEdit && isLast && pageItems.some((q) => {
    if (q.type !== "payment" || answers[q.id]) return false;
    return stateOf(states, q).enabled;
  });
  const formRef = useRef(/** @type {HTMLFormElement | null} */ (null));
  // A new page starts at its top, not wherever the last page was scrolled to.
  useEffect(() => {
    formRef.current?.scrollTo?.({ top: 0 });
  }, [page]);
  const numbering = useMemo(() => {
    const inputs = shown.filter((q) => !isLayoutType(q.type));
    return { positions: new Map(inputs.map((q, i) => [q.id, i + 1])), count: inputs.length };
  }, [shown]);

  /** The payment questions, whose answers are never kept in a draft. */
  const paymentQuestions = useMemo(
    () => questions.filter((q) => q.type === "payment"),
    [questions],
  );
  /** The ids of the payment questions. */
  const paymentIds = useMemo(
    () => new Set(paymentQuestions.map((q) => q.id)),
    [paymentQuestions],
  );

  /** The payments this browser started, kept in storage so a reload or a second try asks for the same one. */
  const [payments, setPayments] = useState(() => {
    if (editLinkToken) return {};
    if (paymentReturn) adoptPaymentSession(searchParams.get("payment_session") || "");
    return readPayments(token);
  });
  const updatePayments = useCallback((change) => {
    setPayments((prev) => {
      const next = change(prev);
      writePayments(token, next);
      return next;
    });
  }, [token]);
  /** What each payment question shows as its price right now. */
  const paymentLabels = useMemo(
    () => (paymentQuestions.length === 0
      ? NO_PAYMENT_LABELS
      : Object.fromEntries(
          paymentQuestions.map((q) => [q.id, paymentAmountLabel(q, answers, variableValues)]),
        )),
    [paymentQuestions, answers, variableValues],
  );
  /** A payment that went through, or a redirect return to finish one. */
  const anyPaid = useMemo(
    () => [...paymentIds].some((id) => payments[id]?.paid === true),
    [paymentIds, payments],
  );
  const resumePending = useMemo(
    () =>
      paymentReturn &&
      !anyPaid &&
      [...paymentIds].some((id) => Boolean(payments[id]?.intentId)),
    [paymentReturn, anyPaid, paymentIds, payments],
  );
  const paidPending = !isEdit && (anyPaid || resumePending);
  /** Forgets that a payment was made here, keeping its id so paying again asks lunad for the same one. */
  const unsettlePayments = useCallback((ids) => {
    setAnswers((prev) => {
      if (!ids.some((id) => prev[id])) return prev;
      const next = { ...prev };
      for (const id of ids) delete next[id];
      return next;
    });
    updatePayments((prev) => {
      const next = { ...prev };
      for (const id of ids) if (next[id]) next[id] = { ...next[id], paid: false };
      return next;
    });
  }, [updatePayments]);
  // A payment made on an earlier visit counts again, until the price it was made at changes.
  useEffect(() => {
    if (isEdit || checkingEdit) return;
    const stale = [];
    const fill = {};
    for (const id of paymentIds) {
      const saved = payments[id];
      if (!saved?.paid) continue;
      const label = paymentLabels[id] || "";
      if (saved.amount && label && saved.amount !== label) stale.push(id);
      else if (answers[id] !== saved.intentId) fill[id] = saved.intentId;
    }
    // The saved payment lives in browser storage, an outside system, so this effect brings the answers in line with it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (stale.length) unsettlePayments(stale);
    else if (Object.keys(fill).length) setAnswers((prev) => ({ ...prev, ...fill }));
  }, [isEdit, checkingEdit, paymentIds, payments, paymentLabels, answers, unsettlePayments]);

  // Autosave a draft in this browser while someone fills the form in. Not for
  // edits of a sent response, and nothing is written until the person changes
  // an answer and at least one real answer is in.
  useEffect(() => {
    if (!autoSave || stage !== "form" || isEdit || checkingEdit) return undefined;
    if (draftEdits === 0 || !hasEnteredAnswer(answers)) return undefined;
    const timer = setTimeout(() => {
      // A payment answer is a paid intent id, never something to keep in this browser's draft.
      const draftAnswers = Object.fromEntries(
        Object.entries(answers).filter(([id]) => !paymentIds.has(id)),
      );
      if (saveDraft(draftStorageKey, { answers: draftAnswers, pageIndex: page, questions })) {
        setDraftSaved((n) => n + 1);
      }
    }, DRAFT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [autoSave, stage, isEdit, checkingEdit, answers, page, questions, draftStorageKey, draftEdits, paymentIds]);

  // The "Draft saved on this device" pill goes away two seconds after the last save.
  useEffect(() => {
    if (draftSaved === 0) return undefined;
    const timer = setTimeout(() => setDraftSaved(0), DRAFT_SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [draftSaved]);

  // After a fresh send, show the thank-you for a moment, then go where the form says.
  useEffect(() => {
    if (!redirectTarget) return undefined;
    const timer = setTimeout(() => window.location.assign(redirectTarget), REDIRECT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [redirectTarget]);

  // Scrub ?edit=/?edit_token= once read — replace, so Back doesn't land on it.
  useEffect(() => {
    if (!urlEdit) return;
    const next = new URLSearchParams(searchParams);
    next.delete("edit");
    next.delete("edit_token");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, urlEdit]);

  useEffect(() => {
    if (!editLinkToken) return undefined;
    const request = new AbortController();
    let cancelled = false;
    const headers = { Accept: "application/json" };
    setSharePassword(headers, sharePassword);
    fetch(
      `/s/${encodeURIComponent(token)}/respond?edit_token=${encodeURIComponent(editLinkToken)}`,
      { headers, signal: request.signal },
    )
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(
            (data && data.error) ||
              (res.status === 404
                ? "Luna can't find answers for that edit link."
                : "Luna couldn't open the answers for that edit link."),
          );
        }
        if (cancelled) return;
        setEditToken(editLinkToken);
        setResponseId(typeof data?.id === "string" ? data.id : "");
        setAnswers(data && typeof data.answers === "object" && data.answers ? data.answers : {});
        setPageIndex(0);
        setHistory([]);
        setIsEdit(true);
        setSession((n) => n + 1);
        setStage("form");
      })
      .catch((err) => {
        if (cancelled) return;
        setEditNotice(apiErrorMessage(err, "Luna couldn't open the answers for that edit link. You can send a new response instead."));
        setStage("form");
      })
      .finally(() => {
        if (!cancelled) setCheckingEdit(false);
      });
    return () => {
      cancelled = true;
      request.abort();
    };
  }, [token, sharePassword, editLinkToken]);

  const editableResponses = useMemo(() => allowEdits
    ? storedResponses.filter((r) => typeof r.edit_token === "string" && r.edit_token !== "")
    : [], [allowEdits, storedResponses]);
  // A return visit still gets its edit link: the newest response this
  // browser can change, unless one was just sent or opened.
  const linkToken = editToken || editableResponses[editableResponses.length - 1]?.edit_token || "";
  const editLink = allowEdits && linkToken
    ? `${window.location.origin}/s/${token}?edit=${encodeURIComponent(linkToken)}`
    : "";

  const setAnswer = useCallback((questionId, value) => {
    setDraftEdits((n) => n + 1);
    setAnswers((prev) => Object.hasOwn(prev, questionId) && Object.is(prev[questionId], value)
      ? prev : { ...prev, [questionId]: value });
    setErrors((prev) => {
      if (!prev[questionId]) return prev;
      const next = { ...prev };
      delete next[questionId];
      return next;
    });
  }, []);
  const onUploadBusy = useCallback((busy) => {
    setUploadsInFlight((n) => Math.max(0, n + (busy ? 1 : -1)));
  }, []);

  function openEdit(entry) {
    setEditToken(typeof entry.edit_token === "string" ? entry.edit_token : "");
    setResponseId(entry.id);
    setAnswers(entry.answers && typeof entry.answers === "object" ? entry.answers : {});
    setPageIndex(0);
    setHistory([]);
    setIsEdit(true);
    setErrors({});
    setSubmitError("");
    setRedirectTarget("");
    setSession((n) => n + 1);
    setStage("form");
  }

  /** Clear this browser's draft and go back to the answers a fresh response starts with. */
  function startOver() {
    clearDraft(draftStorageKey);
    setAnswers(freshAnswers());
    setDraftRestored(false);
    setDraftEdits(0);
    setDraftSaved(0);
    setPageIndex(0);
    setHistory([]);
    setErrors({});
    setSubmitError("");
    setSession((n) => n + 1);
  }

  function respondAgain() {
    setAnswers(freshAnswers());
    setDraftRestored(false);
    setDraftEdits(0);
    setPageIndex(0);
    setHistory([]);
    setEditToken("");
    setResponseId("");
    setIsEdit(false);
    setErrors({});
    setSubmitError("");
    setJustSent(false);
    setRedirectTarget("");
    setSession((n) => n + 1);
    setStage("form");
  }

  function startEditing() {
    if (editableResponses.length === 1) openEdit(editableResponses[0]);
    else setStage("picking");
  }

  /** Only the answers of items on a page the person reaches, visible and enabled, as the server counts them. A skipped answer stays in `answers` for later. */
  function answersToSend() {
    /** @type {Record<string, unknown>} */
    const body = {};
    for (const q of shown) {
      if (!isLayoutType(q.type) && stateOf(states, q).enabled && (q.id in answers || q.type === "toggle")) {
        body[q.id] = answerFor(q, answers);
      }
    }
    return body;
  }

  function validate(items = shown) {
    /** @type {Record<string, string>} */
    const next = {};
    for (const q of items) {
      // Layout blocks take no answer. A disabled item is read-only, so the person cannot fix it and nothing is checked.
      if (isLayoutType(q.type)) continue;
      const state = stateOf(states, q);
      if (!state.enabled) continue;
      const value = answerFor(q, answers);
      if ((state.required || q.type === "payment") && !isAnswered(q, value)) {
        next[q.id] = "This one needs an answer.";
        continue;
      }
      const incomplete = incompleteAnswerMessage(q, value);
      if (incomplete) {
        next[q.id] = incomplete;
        continue;
      }
      // A date range that was cleared back to two blank dates is an empty answer, not a half-filled one.
      const range = /** @type {{ start?: unknown, end?: unknown } | null | undefined} */ (value);
      const cleared = q.type === "date_range" && range?.start === "" && range?.end === "";
      // A date question with a time sends YYYY-MM-DDTHH:MM; the shared date rule knows only the day, so check the day and the time on their own.
      const stamp = q.type === "date" && q.config?.includeTime && typeof value === "string" ? /^(.{10})T(.{5})$/.exec(value) : null;
      const rejected = cleared
        ? null
        : stamp
          ? checkAnswer(q, stamp[1]) || checkAnswer({ type: "time", config: {} }, stamp[2])
          : checkAnswer(q, value);
      if (rejected) {
        next[q.id] = rejected;
        continue;
      }
      if (q.type === "email" && isAnswered(q, value) && !isEmailAddress(value)) {
        next[q.id] = "That doesn't look like an email address. Check for an @ and a dot, like name@example.com.";
      }
      if (q.type === "number" && isAnswered(q, value)) {
        const n = Number(value);
        const min = q.config?.min;
        const max = q.config?.max;
        if (!Number.isFinite(n)) next[q.id] = "Enter a number.";
        else if (typeof min === "number" && n < min) next[q.id] = `Enter at least ${min}.`;
        else if (typeof max === "number" && n > max) next[q.id] = `Enter at most ${max}.`;
      }
    }
    return next;
  }

  /** Show the errors on this page, then scroll to and shake the first one. */
  function showPageErrors(items, found) {
    // Pressing Send again on the same unanswered questions must not commit the
    // same errors twice: an equal object keeps the previous state, so React
    // bails out of the render and the second press only shakes.
    setErrors((prev) => (sameErrors(prev, found) ? prev : found));
    const first = items.find((q) => found[q.id]);
    const el = first ? document.getElementById(`q-${first.id}`) : null;
    // The scroll lands in one step, not a smooth one: it is about to be chased
    // by the error text growing the page and by the shake, and a smooth scroll
    // spends every frame of its travel on the main thread, next to the commit
    // that draws the errors. Nothing in the app sets `scroll-behavior`, so
    // `auto` is instant here.
    el?.scrollIntoView?.({ block: "center", behavior: "auto" });
    const field = el?.querySelector?.("input, textarea, select, button");
    // Focus is not allowed to scroll: the line above already put the field
    // where it belongs, and a focus scroll would start a second one behind it.
    if (field instanceof HTMLElement) field.focus({ preventScroll: true });
    // shakeElement fires the error haptic with the shake.
    if (el) shakeElement(el);
  }

  async function submit() {
    if (submitting || payDue) return;
    if (uploadsInFlight > 0) {
      setSubmitError("Wait for the file to finish attaching, then send.");
      return;
    }
    // Earlier pages were checked when the person pressed Next, so only this page is checked here.
    const found = validate(pageItems);
    if (Object.keys(found).length) {
      showPageErrors(pageItems, found);
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    const tokenToUse = allowEdits ? editToken || newEditToken() : "";
    try {
      const headers = withCsrfHeaders("POST", {
        "Content-Type": "application/json",
        Accept: "application/json",
      });
      setSharePassword(headers, sharePassword);
      const payload = { answers: answersToSend() };
      if (version) payload.form_version = version;
      if (allowEdits) {
        payload.edit_token = tokenToUse;
        if (responseId) payload.response_id = responseId;
      }
      const res = await fetch(`/s/${encodeURIComponent(token)}/respond`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 402) {
          // The payment did not check out: ask for it again. lunad hands back the same one if it did go through.
          // An edit never takes a new payment: the saved one stays.
          if (!isEdit) unsettlePayments([...paymentIds]);
          throw new Error("Luna could not confirm your payment. Press Pay again; you will not be charged twice if it already went through.");
        }
        throw new Error(
          (data && data.error) || "Luna couldn't save your answers. Send them again.",
        );
      }
      const id = typeof data?.id === "string" ? data.id : responseId;
      const issued = allowEdits && data && typeof data.edit_token === "string" ? data.edit_token : "";
      writeCookie(cookieName("done", token), "1");
      // The payment now belongs to the saved response, so the next response starts clean.
      updatePayments(() => ({}));
      // The answers are sent, so the draft has done its job.
      clearDraft(draftStorageKey);
      if (id) {
        const entry = allowEdits
          ? { id, edit_token: issued || tokenToUse, at: Date.now(), answers: answersToSend() }
          : { id, at: Date.now(), answers: answersToSend() };
        const next = saveStoredResponse(token, entry);
        if (next) setStoredResponses(next);
      }
      setEditToken(allowEdits ? issued || tokenToUse : "");
      if (id) setResponseId(id);
      // Only a fresh send goes on to the form's redirect address; saving an edit stays on the done screen.
      setRedirectTarget(!isEdit && redirectUrl ? redirectUrl : "");
      setIsEdit(true);
      setJustSent(true);
      setStage("done");
      haptic("success");
    } catch (err) {
      haptic("error");
      setSubmitError(apiErrorMessage(err, "Luna couldn't save your answers. Send them again."));
    } finally {
      setSubmitting(false);
    }
  }

  /** Check this page, then move to the page the answers route to. */
  function goNext() {
    if (isLast) return;
    const found = validate(pageItems);
    if (Object.keys(found).length) {
      showPageErrors(pageItems, found);
      return;
    }
    setErrors({});
    setHistory((trail) => [...trail, page]);
    setPageIndex(nextTarget);
  }

  /** Go back to the page the person came from, which routing may not make the one before it. */
  function goBack() {
    const previous = history[history.length - 1];
    if (previous === undefined) return;
    setErrors({});
    setHistory((trail) => trail.slice(0, -1));
    setPageIndex(previous);
  }

  const sendLabel = isEdit ? "Save changes" : submitText || "Submit";

  // A paid answer may still send after the owner stopped collecting; once it
  // is sent, the thank-you screen wins over the closed notice.
  if (!accepting && !paidPending && !justSent) {
    return (
      <StageCard
        title={form?.title || "This form"}
        subtitle={closedMessage || settingText(settings, "closedMessage") || "This form isn't collecting answers anymore."}
      />
    );
  }

  if (checkingEdit) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center" role="status" aria-label="Opening your answers">
        <div className="flex items-center gap-3 text-secondary">
          <p className="font-mono text-sm">Opening…</p>
          <Spinner size="md" decorative />
        </div>
      </div>
    );
  }

  return (
    <AnimatePresence mode="wait" initial={false}>
      {stage === "picking" ? (
        <StageMotion key="picking">
          <ResponsePicker
            responses={editableResponses}
            questions={questions}
            onPick={openEdit}
            onBack={() => setStage("done")}
          />
        </StageMotion>
      ) : stage === "done" ? (
        <StageMotion key="done">
          <DoneScreen
            title={justSent
              ? thankYou
              : storedResponses.length > 1
                ? `You've sent ${storedResponses.length} responses to this form`
                : "You've answered this form"}
            editLink={editLink}
            canEdit={editableResponses.length > 0}
            editCount={editableResponses.length}
            canRespondAgain={!limitOne && !full && allowRefill}
            refillText={refillText}
            redirecting={redirectTarget !== ""}
            limitOne={limitOne}
            onEdit={startEditing}
            onRespondAgain={respondAgain}
          />
        </StageMotion>
      ) : full && !isEdit && !paidPending ? (
        <StageMotion key="full">
          <StageCard
            title={form?.title || "This form"}
            subtitle={closedMessage || settingText(settings, "fullMessage") || "This form has all the answers it can take."}
          />
        </StageMotion>
      ) : (
        <StageMotion key={`form-${session}`} className="flex min-h-0 flex-1 flex-col">
          <form
            ref={formRef}
            className="flex min-h-0 flex-1 flex-col overflow-y-auto"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              // Enter in a field moves to the next page; only the last page sends.
              if (!isLast) goNext();
              else submit();
            }}
          >
            <div className="mx-auto w-full max-w-2xl space-y-4 p-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:p-6">
              {editNotice && <PageNotice variant="warning">{editNotice}</PageNotice>}
              {paidPending && (!accepting || full) ? (
                <PageNotice variant="info">
                  {anyPaid
                    ? "Your payment went through. Send your answers to finish."
                    : "Finish your payment to send your answers."}
                </PageNotice>
              ) : null}
              <div className="rounded-large-element surface-secondary p-5 space-y-2">
                {isEdit ? (
                  <p className="font-mono text-xs font-normal">
                    Changing your answers
                  </p>
                ) : null}
                <h1 className="font-mono text-xl font-normal text-primary">
                  {form?.title || "Untitled form"}
                </h1>
                {form?.description ? (
                  <p className="whitespace-pre-wrap text-sm text-primary">{form.description}</p>
                ) : null}
                {isEdit && (
                  <p className="text-sm text-primary">
                    Change what you need, then save. Your earlier answers are filled in.
                  </p>
                )}
              </div>

              <PageProgress current={progressCurrent} total={progressTotal} />

              {shown.length === 0 ? (
                <p className="m-late text-sm text-secondary">
                  This form has no questions yet. Check back later.
                </p>
              ) : (
                <>
                  {pageSection && (pageSection.label || pageSection.help) ? (
                    <div key={pageSection.id} className="m-late rounded-large-element surface-secondary p-5">
                      <SectionHeader title={fill(pageSection.label)} description={fill(pageSection.help)} />
                    </div>
                  ) : null}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <AnimatePresence initial={false}>
                      {pageItems.map((question) => {
                        // A half-width item shares a row with its neighbour on wide screens.
                        const span = question.width === "half" ? "col-span-1" : "col-span-full";
                        return isLayoutType(question.type) ? (
                          <LayoutItem
                            key={question.id}
                            question={blockFor(question)}
                            token={token}
                            layoutRevision={layoutRevision}
                            className={span}
                          />
                        ) : (
                          <ResponseQuestion
                            key={question.id}
                            className={span}
                            question={displayFor(question)}
                            helpText={fill(question.help)}
                            index={(numbering.positions.get(question.id) ?? 1) - 1}
                            count={numbering.count}
                            layoutRevision={layoutRevision}
                            session={session}
                            value={answerFor(question, answers)}
                            error={errors[question.id] || ""}
                            required={stateOf(states, question).required}
                            disabled={!stateOf(states, question).enabled || (isEdit && question.type === "payment")}
                            token={token}
                            sharePassword={sharePassword}
                            onAnswer={setAnswer}
                            onUploadBusy={onUploadBusy}
                            payment={question.type === "payment" ? {
                              createIntent: ({ intentId } = { intentId: "" }) => createPaymentIntent(token, answersToSend(), sharePassword, intentId, version),
                              amountLabel: paymentLabels[question.id] || "",
                              intentId: payments[question.id]?.intentId || "",
                              resume: paymentReturn,
                              onIntent: (intentId) => updatePayments((prev) => (
                                prev[question.id]?.intentId === intentId
                                  ? prev
                                  : {
                                      ...prev,
                                      [question.id]: {
                                        intentId,
                                        paid: false,
                                        amount: paymentLabels[question.id] || "",
                                        session: paymentSession(),
                                      },
                                    }
                              )),
                              onPaid: (intentId) => updatePayments((prev) => ({
                                ...prev,
                                [question.id]: {
                                  intentId,
                                  paid: true,
                                  amount: paymentLabels[question.id] || "",
                                  session: paymentSession(),
                                },
                              })),
                            } : undefined}
                          />
                        );
                      })}
                    </AnimatePresence>
                  </div>
                </>
              )}

              {submitError && <InlineError surface="primary">{submitError}</InlineError>}

              {shown.length > 0 && pages.length > 1 && (
                <PageNav
                  canBack={history.length > 0}
                  isLast={isLast}
                  submitText={uploadsInFlight > 0 ? "Attaching…" : submitting ? "Sending…" : sendLabel}
                  submitting={submitting || uploadsInFlight > 0 || payDue}
                  onBack={goBack}
                  onNext={goNext}
                  onSubmit={submit}
                />
              )}

              {shown.length > 0 && pages.length === 1 && (
                <Motion.div layout="position" layoutDependency={layoutRevision} transition={FORM_SPRING} className="flex justify-end">
                  <Button
                    variant="secondary"
                    surface="primary"
                    type="submit"
                    disabled={submitting || uploadsInFlight > 0 || payDue}
                  >
                    {uploadsInFlight > 0
                      ? "Attaching…"
                      : submitting
                        ? "Sending…"
                        : sendLabel}
                    <Send size={ICON_SIZE.sm} aria-hidden="true" />
                  </Button>
                </Motion.div>
              )}

              {payDue && (
                <p className="text-sm text-secondary" role="status">
                  Pay above to send.
                </p>
              )}

              {autoSave && !isEdit && shown.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span role="status" aria-live="polite">
                    {draftSaved > 0 && (
                      <span className="m-late inline-flex rounded-pill surface-secondary px-3 py-1 text-xs text-primary">
                        Draft saved on this device
                      </span>
                    )}
                  </span>
                  {draftRestored && (
                    <Button type="button" variant="ghost" surface="primary" onClick={startOver}>
                      <RotateCcw size={ICON_SIZE.sm} aria-hidden="true" />
                      Start over
                    </Button>
                  )}
                </div>
              )}
            </div>
          </form>
        </StageMotion>
      )}
    </AnimatePresence>
  );
}

Responder.propTypes = FormResponder.propTypes;

/**
 * A block that shows something and takes no answer: a section title, text, a
 * heading, a divider, a picture or a video. It sits on a card so its text has
 * the card's contrast.
 * @param {{ question: FormQuestion, token: string, layoutRevision: string, className?: string }} props
 */
function LayoutItemView({ question, token, layoutRevision, className = "" }) {
  return (
    <Motion.section
      layout="position"
      layoutDependency={layoutRevision}
      id={`q-${question.id}`}
      initial={{ opacity: 0, height: 0, y: -8 }}
      animate={{ opacity: 1, height: "auto", y: 0 }}
      exit={{ opacity: 0, height: 0 }}
      transition={FORM_RESIZE}
      className={cn("overflow-hidden", className)}
    >
      <div className="rounded-large-element surface-secondary p-5">
        {question.type === "section" ? (
          <SectionHeader title={question.label || ""} description={question.help || ""} />
        ) : (
          <LayoutBlock
            block={/** @type {any} */ (question)}
            renderImage={(name) => (
              <img
                loading="lazy"
                decoding="async"
                src={`/s/${encodeURIComponent(token)}/form-image?name=${encodeURIComponent(name)}`}
                alt={question.imageAlt || ""}
                className="max-h-64 w-full object-contain"
              />
            )}
          />
        )}
      </div>
    </Motion.section>
  );
}

LayoutItemView.propTypes = {
  question: PropTypes.object.isRequired,
  token: PropTypes.string.isRequired,
  layoutRevision: PropTypes.string.isRequired,
  className: PropTypes.string,
};

/**
 * Layout blocks are given a fresh filled-in object on every render; compare
 * what they draw instead so an answer typed elsewhere does not rebuild them.
 * @param {Record<string, any>} prev @param {Record<string, any>} next
 */
function sameLayoutItem(prev, next) {
  if (
    prev.token !== next.token ||
    prev.layoutRevision !== next.layoutRevision ||
    prev.className !== next.className
  ) {
    return false;
  }
  const a = prev.question;
  const b = next.question;
  return (
    a.id === b.id &&
    a.type === b.type &&
    a.label === b.label &&
    a.help === b.help &&
    a.image === b.image &&
    a.imageAlt === b.imageAlt &&
    a.config?.url === b.config?.url
  );
}

const LayoutItem = memo(LayoutItemView, sameLayoutItem);

const ResponseQuestion = memo(/**
 * @param {{
 *   question: FormQuestion,
 *   helpText: string,
 *   index: number,
 *   count: number,
 *   layoutRevision: string,
 *   session: number,
 *   value: unknown,
 *   error: string,
 *   required: boolean,
 *   disabled: boolean,
 *   token: string,
 *   sharePassword: string,
 *   onAnswer: (id: string, value: unknown) => void,
 *   onUploadBusy: (busy: boolean) => void,
 *   className?: string,
 *   payment?: { createIntent: (opts: { intentId: string }) => Promise<any>, amountLabel: string, intentId: string, resume?: boolean, onIntent: (id: string) => void, onPaid: (id: string) => void },
 * }} props
 */ function ResponseQuestion({
  question, helpText, index, count, layoutRevision, session, value, error, required, disabled, token, sharePassword, onAnswer, onUploadBusy, className, payment,
}) {
  const helpAbove = question.helpPosition === "above";
  // The help text has {{name}} filled in with the latest answers and variables.
  const help = helpText ? <p className="text-sm text-primary">{helpText}</p> : null;
  return (
    <Motion.section
      layout="position"
      layoutDependency={layoutRevision}
      id={`q-${question.id}`}
      initial={{ opacity: 0, height: 0, y: -8 }}
      animate={{ opacity: 1, height: "auto", y: 0 }}
      exit={{ opacity: 0, height: 0 }}
      transition={FORM_RESIZE}
      className={cn("overflow-hidden", className)}
    >
      <div className="rounded-large-element surface-secondary p-5 space-y-3">
        <p className="font-mono text-xs font-normal">
          {index + 1} of {count}
          {required && !disabled ? " · required" : ""}
        </p>
        {/* A hidden label stays in the page for screen readers, which still name the field from it. */}
        <h2
          className={cn("text-base text-primary", question.hideLabel === true && "sr-only")}
          id={`q-${question.id}-label`}
        >
          {question.label || "Untitled question"}
        </h2>
        {/* Help sits below the answer unless the question asks for it between the label and the answer. */}
        {helpAbove && help}
        {question.image ? (
          <img
            loading={index === 0 ? "eager" : "lazy"}
            decoding="async"
            src={`/s/${encodeURIComponent(token)}/form-image?name=${encodeURIComponent(question.image)}`}
            alt={
              question.imageAlt ||
              (question.label
                ? `Picture for “${question.label}”`
                : "Picture for this question")
            }
            className="max-h-64 w-full rounded-large-element object-contain surface-primary"
          />
        ) : null}
        <QuestionField
          key={`${session}:${question.id}`}
          question={question}
          value={value}
          error={error}
          token={token}
          sharePassword={sharePassword}
          onAnswer={(next) => onAnswer(question.id, next)}
          onUploadBusy={onUploadBusy}
          disabled={disabled}
          payment={payment}
        />
        {!helpAbove && help}
      </div>
    </Motion.section>
  );
});


/** Screens cross-fade and rise when the stage changes. */
function StageMotion({ children, className = "flex min-h-0 flex-1 flex-col" }) {
  return (
    <Motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={FORM_STAGE}
      className={className}
    >
      {children}
    </Motion.div>
  );
}

StageMotion.propTypes = {
  children: PropTypes.node,
  className: PropTypes.string,
};

/**
 * @param {{
 *   title: string,
 *   editLink: string,
 *   canEdit: boolean,
 *   editCount: number,
 *   canRespondAgain: boolean,
 *   refillText?: string,
 *   redirecting?: boolean,
 *   limitOne: boolean,
 *   onEdit: () => void,
 *   onRespondAgain: () => void,
 * }} props
 */
function DoneScreen({
  title,
  editLink,
  canEdit,
  editCount,
  canRespondAgain,
  refillText = "",
  redirecting = false,
  limitOne,
  onEdit,
  onRespondAgain,
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4">
      <div className="w-full max-w-xl space-y-4 text-center">
        <Motion.div
          initial={{ scale: 0.4, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={FORM_SPRING}
        >
          {/* Hero mark for the done screen, sized per page (above the shared ICON_SIZE scale). */}
          <CheckCircle2 size={64} className="mx-auto text-success" aria-hidden="true" />
        </Motion.div>
        <h1 className="font-mono text-2xl text-secondary">{title}</h1>
        {editLink && (
          <div className="space-y-2">
            <p className="text-sm text-secondary">
              Keep this link to change your answers later, on any device. Anyone with this link can change your answers.
            </p>
            <CopyableValue value={editLink} surface="primary" />
          </div>
        )}
        <div className="flex flex-wrap items-center justify-center gap-2">
          {canEdit && (
            <Button variant="secondary" surface="primary" size="lg" onClick={onEdit}>
              <Pencil size={ICON_SIZE.sm} aria-hidden="true" />
              {editCount === 1 ? "Change my answers" : "Change a response"}
            </Button>
          )}
          {canRespondAgain && (
            <Button variant="ghost" surface="primary" size="lg" onClick={onRespondAgain}>
              <Send size={ICON_SIZE.sm} aria-hidden="true" />
              {refillText || "Send another response"}
            </Button>
          )}
        </div>
        {redirecting && (
          <p className="text-sm text-secondary" role="status">
            Taking you to the next page.
          </p>
        )}
        {limitOne && (
          <p className="text-xs text-secondary">
            This form takes one response per browser.
          </p>
        )}
      </div>
    </div>
  );
}

DoneScreen.propTypes = {
  title: PropTypes.string.isRequired,
  editLink: PropTypes.string,
  canEdit: PropTypes.bool,
  editCount: PropTypes.number,
  canRespondAgain: PropTypes.bool,
  refillText: PropTypes.string,
  redirecting: PropTypes.bool,
  limitOne: PropTypes.bool,
  onEdit: PropTypes.func.isRequired,
  onRespondAgain: PropTypes.func.isRequired,
};

/**
 * @param {{ title: string, subtitle: string, action?: import("react").ReactNode }} props
 */
function StageCard({ title, subtitle, action }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-4">
      <div className="w-full max-w-xl space-y-3 text-center">
        <h1 className="font-mono text-2xl text-secondary">{title}</h1>
        {subtitle && <p className="text-sm text-secondary">{subtitle}</p>}
        {action}
      </div>
    </div>
  );
}

StageCard.propTypes = {
  title: PropTypes.string.isRequired,
  subtitle: PropTypes.string,
  action: PropTypes.node,
};

/**
 * @param {{
 *   responses: StoredResponse[],
 *   questions: FormQuestion[],
 *   onPick: (entry: StoredResponse) => void,
 *   onBack: () => void,
 * }} props
 */
function ResponsePicker({ responses, questions, onPick, onBack }) {
  const { formatDateTime } = useTimeFormat();
  const inputs = questions.filter((q) => !isLayoutType(q.type));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <div className="w-full max-w-xl space-y-4">
          <h1 className="font-mono text-xl text-secondary">Which response do you want to change?</h1>
          <div className="space-y-2">
            {responses.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="flex w-full flex-col gap-1 rounded-large-element surface-secondary p-4 text-left m-state m-press-row focus-visible:ring-2 focus-visible:ring-accent no-focus-outline"
                onClick={() => {
                  haptic("selection");
                  onPick(entry);
                }}
              >
                <span className="font-mono text-xs font-normal">Sent {formatSentAt(entry.at, formatDateTime)}</span>
                <span className="truncate text-sm text-primary">
                  {responsePreview(entry, inputs)}
                </span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" surface="primary" onClick={onBack}>
              <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />
              Back
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

ResponsePicker.propTypes = {
  responses: PropTypes.arrayOf(PropTypes.object).isRequired,
  questions: PropTypes.arrayOf(PropTypes.object).isRequired,
  onPick: PropTypes.func.isRequired,
  onBack: PropTypes.func.isRequired,
};

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

/**
 * The mark in front of a choice: a dot that fills for one-pick questions, a
 * tick box for checkboxes. The pill keeps its surface when picked; the solid
 * mark and the accent outline carry the checked state.
 */
function ChoiceMark({ multi, checked }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-5 shrink-0 items-center justify-center border-2 m-state",
        multi ? "rounded-md" : "rounded-full",
        checked ? "border-secondary surface-secondary" : "border-secondary/50",
      )}
    >
      {multi ? (
        <svg
          viewBox="0 0 12 12"
          fill="none"
          className={cn(
            "size-3 m-tick",
            checked ? "scale-100" : "scale-0",
          )}
        >
          <path d="M2.5 6L5 8.5L9.5 3.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <span
          className={cn(
            "size-2 rounded-full surface-primary m-tick",
            checked ? "scale-100" : "scale-0",
          )}
        />
      )}
    </span>
  );
}

ChoiceMark.propTypes = {
  multi: PropTypes.bool,
  checked: PropTypes.bool,
};

/**
 * @param {{ multi?: boolean, checked: boolean, onClick: () => void, children: import("react").ReactNode }} props
 */
function ChoicePill({ multi = false, checked, onClick, children }) {
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={checked}
      className={cn(
        "flex w-full items-center gap-3 rounded-pill border-2 px-4 py-3 text-left text-base m-state m-press-row",
        "focus-visible:ring-2 focus-visible:ring-accent no-focus-outline",
        "surface-primary",
        checked ? "border-accent" : "border-secondary/30 hover:border-secondary",
      )}
      onClick={() => {
        haptic("selection");
        onClick();
      }}
    >
      <ChoiceMark multi={multi} checked={checked} />
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}

ChoicePill.propTypes = {
  multi: PropTypes.bool,
  checked: PropTypes.bool.isRequired,
  onClick: PropTypes.func.isRequired,
  children: PropTypes.node,
};

/**
 * The answer control for one question, on the same card the editor shows.
 * Mounted fresh for every response opened (keyed by session), so nothing
 * typed for one response leaks into another.
 * @param {{
 *   question: FormQuestion,
 *   value: unknown,
 *   error?: string,
 *   token: string,
 *   sharePassword?: string,
 *   onAnswer: (value: unknown) => void,
 *   onUploadBusy?: (busy: boolean) => void,
 *   disabled?: boolean,
 *   payment?: { createIntent: (opts: { intentId: string }) => Promise<any>, amountLabel: string, intentId: string, resume?: boolean, onIntent: (id: string) => void, onPaid: (id: string) => void },
 * }} props
 */
function QuestionField({
  question,
  value,
  error,
  token,
  sharePassword,
  onAnswer,
  onUploadBusy,
  disabled,
  payment,
}) {
  const options = answerOptions(question);
  const allowOther = question?.config?.allowOther === true;
  const picked = Array.isArray(value) ? value.map(String) : value != null && value !== "" ? [String(value)] : [];
  const initialOther = allowOther ? picked.find((p) => !options.includes(p)) || "" : "";
  // "Other" keeps its own text and on/off state, so typing words that
  // happen to match an option doesn't flip the pick or clear the box.
  const [otherText, setOtherText] = useState(initialOther);
  const [otherOn, setOtherOn] = useState(initialOther !== "");
  const [uploading, setUploading] = useState(false);
  const fileKinds = allowedFileKinds(question?.config?.allowedFiles);
  const configuredMb = Number(question?.config?.maxFileMb);
  const fileMaxMb = configuredMb > 0 ? Math.min(configuredMb, MAX_UPLOAD_BYTES / 1048576) : MAX_UPLOAD_BYTES / 1048576;
  const fileMaxBytes = fileMaxMb * 1048576;
  const [uploadError, setUploadError] = useState("");
  const [fileLabel, setFileLabel] = useState("");
  const fileRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const otherRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const labelId = `q-${question.id}-label`;
  const fieldId = `q-${question.id}-field`;

  /**
   * Upload for the signature and several-files questions; keeps the Send button
   * waiting while it runs. The name lunad returns is the answer, unchanged.
   * @param {File | Blob} file
   * @param {string} [questionId]
   */
  async function upload(file, questionId = question.id) {
    onUploadBusy?.(true);
    try {
      return await uploadAnswerFile(token, sharePassword, questionId, file);
    } finally {
      onUploadBusy?.(false);
    }
  }

  function focusField(e) {
    e.currentTarget.scrollIntoView?.({ block: "center", behavior: motionIsInstant() ? "auto" : "smooth" });
  }

  async function onFile(file) {
    if (!file) return;
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (!isAllowedUploadName(file.name) || !fileKinds.exts.includes(ext)) {
      haptic("error");
      setUploadError(`Attach ${fileKinds.label}.`);
      return;
    }
    if (file.size > fileMaxBytes) {
      haptic("error");
      setUploadError(`That file is over ${fileMaxMb} MB. Choose a smaller file.`);
      return;
    }
    setUploading(true);
    onUploadBusy?.(true);
    setUploadError("");
    try {
      const name = await uploadAnswerFile(token, sharePassword, question.id, file);
      setFileLabel(file.name);
      onAnswer(name);
      haptic("success");
    } catch (err) {
      haptic("error");
      setUploadError(apiErrorMessage(err, "Luna couldn't attach that file. Try again."));
    } finally {
      setUploading(false);
      onUploadBusy?.(false);
    }
  }

  function pickOther(multi) {
    const next = !otherOn;
    setOtherOn(next);
    if (next) setTimeout(() => otherRef.current?.focus(), 0);
    if (multi) {
      const kept = picked.filter((p) => options.includes(p));
      onAnswer(next && otherText ? [...kept, otherText] : kept);
    } else {
      onAnswer(next ? otherText : "");
    }
  }

  function typeOther(text, multi) {
    setOtherText(text);
    setOtherOn(true);
    if (multi) {
      const kept = picked.filter((p) => options.includes(p));
      onAnswer(text ? [...kept, text] : kept);
    } else {
      onAnswer(text);
    }
  }

  const single = question.type === "choice" || question.type === "yes_no";
  const multi = question.type === "multi_choice";

  // A disabled fieldset makes every control inside it read-only: pills, the dropdown, buttons and inputs.
  return (
    <fieldset disabled={Boolean(disabled)} className="flex min-w-0 flex-col gap-3">
      {single || multi ? (
        <div
          className="flex flex-col gap-2"
          role={multi ? "group" : "radiogroup"}
          aria-labelledby={labelId}
        >
          {options.map((option) => {
            const stored = question.type === "yes_no" ? (option === "Yes" ? "yes" : "no") : option;
            const checked = multi ? picked.includes(option) : !otherOn && value === stored;
            return (
              <ChoicePill
                key={option}
                multi={multi}
                checked={checked}
                onClick={() => {
                  if (multi) {
                    onAnswer(checked ? picked.filter((p) => p !== option) : [...picked, option]);
                  } else {
                    setOtherOn(false);
                    onAnswer(stored);
                  }
                }}
              >
                {option}
              </ChoicePill>
            );
          })}
          {allowOther && question.type !== "yes_no" && (
            <div className="flex flex-col gap-2">
              <ChoicePill multi={multi} checked={otherOn} onClick={() => pickOther(multi)}>
                Other
              </ChoicePill>
              <AnimatePresence initial={false}>
                {otherOn ? (
                  <Motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={FORM_RESIZE}
                    className="overflow-hidden"
                  >
                    <input
                      ref={otherRef}
                      className={inputClass}
                      value={otherText}
                      onFocus={focusField}
                      onChange={(e) => typeOther(e.target.value, multi)}
                      placeholder="Type your answer"
                      aria-label="Other answer"
                      disabled={disabled}
                      aria-disabled={disabled || undefined}
                    />
                  </Motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          )}
        </div>
      ) : question.type === "dropdown" ? (
        <div className="space-y-2">
          <Dropdown
            options={[
              ...options.map((option) => ({ value: option, label: option })),
              ...(allowOther ? [{ value: OTHER_VALUE, label: "Other" }] : []),
            ]}
            value={otherOn ? OTHER_VALUE : options.includes(String(value ?? "")) ? String(value) : ""}
            onChange={(next) => {
              if (next === OTHER_VALUE) {
                setOtherOn(true);
                onAnswer(otherText);
                setTimeout(() => otherRef.current?.focus(), 0);
              } else {
                setOtherOn(false);
                onAnswer(next);
              }
            }}
            placeholder="Pick one…"
            bg="primary"
            fullWidth
            aria-label={question.label || "Pick one"}
          />
          <AnimatePresence initial={false}>
            {allowOther && otherOn ? (
              <Motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={FORM_RESIZE}
                className="overflow-hidden"
              >
                <input
                  ref={otherRef}
                  className={inputClass}
                  value={otherText}
                  onFocus={focusField}
                  onChange={(e) => typeOther(e.target.value, false)}
                  placeholder="Type your answer"
                  aria-label="Other answer"
                  disabled={disabled}
                  aria-disabled={disabled || undefined}
                />
              </Motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      ) : question.type === "agree" ? (
        <AgreeInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "toggle" ? (
        <ToggleInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "rating" ? (
        <RatingInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "scale" ? (
        <ScaleInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "slider" ? (
        <SliderInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "ranking" ? (
        <RankingInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "matrix" ? (
        <MatrixInput id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "time" ? (
        <TimeAnswer id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "date_range" ? (
        <DateRangeAnswer id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "barcode" ? (
        <BarcodeInput id={fieldId} question={/** @type {any} */ (question)} value={typeof value === "string" ? value : ""} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "signature" ? (
        <SignatureInput
          id={fieldId}
          question={/** @type {any} */ (question)}
          value={typeof value === "string" ? value : ""}
          onChange={onAnswer}
          disabled={disabled}
          upload={upload}
        />
      ) : question.type === "multi_file" ? (
        <MultiFileInput
          id={fieldId}
          question={/** @type {any} */ (question)}
          value={Array.isArray(value) ? value : []}
          onChange={onAnswer}
          disabled={disabled}
          upload={upload}
        />
      ) : question.type === "date" ? (
        <DateAnswer id={fieldId} question={question} value={value} onChange={onAnswer} disabled={disabled} />
      ) : question.type === "number" ? (
        <input
          type="number"
          inputMode="decimal"
          className={inputClass}
          disabled={disabled}
          aria-disabled={disabled || undefined}
          value={value == null ? "" : String(value)}
          min={typeof question.config?.min === "number" ? question.config.min : undefined}
          max={typeof question.config?.max === "number" ? question.config.max : undefined}
          onFocus={focusField}
          onChange={(e) => onAnswer(e.target.value === "" ? "" : Number(e.target.value))}
          placeholder="0"
          aria-labelledby={labelId}
        />
      ) : TEXT_TYPES.has(question.type) ? (
        // The question's own placeholder, length limit, format and several lines apply here.
        <TextAnswer
          id={fieldId}
          labelledBy={labelId}
          question={question}
          value={value}
          onChange={onAnswer}
          disabled={disabled}
        />
      ) : question.type === "payment" ? (
        <PaymentInput
          value={typeof value === "string" ? value : ""}
          amountLabel={payment?.amountLabel ?? ""}
          intentId={payment?.intentId ?? ""}
          createIntent={payment.createIntent}
          onIntent={payment?.onIntent}
          onPaid={(intentId) => {
            onAnswer(intentId);
            payment?.onPaid?.(intentId);
          }}
          disabled={disabled}
        />
      ) : question.type === "file" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              surface="secondary"
              disabled={uploading}
              aria-describedby={labelId}
              onClick={() => fileRef.current?.click()}
            >
              <Upload size={ICON_SIZE.sm} aria-hidden="true" />
              {uploading ? "Attaching…" : typeof value === "string" && value ? "Attach a different file" : `Attach ${fileKinds.label}`}
            </Button>
            {typeof value === "string" && value && !uploading ? (
              <Button
                type="button"
                variant="ghost"
                surface="secondary"
                onClick={() => {
                  setFileLabel("");
                  onAnswer("");
                }}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Remove
              </Button>
            ) : null}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept={fileKinds.accept}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              onFile(file);
            }}
          />
          {typeof value === "string" && value ? (
            <p className="text-sm text-primary">
              Attached: {fileLabel || "your file"}
            </p>
          ) : null}
          {uploadError && <InlineError>{uploadError}</InlineError>}
        </div>
      ) : question.type === "long_text" ? (
        <LongTextAnswer
          id={fieldId}
          labelledBy={labelId}
          question={question}
          value={value}
          onChange={onAnswer}
          disabled={disabled}
        />
      ) : (
        <input
          type="text"
          className={inputClass}
          disabled={disabled}
          aria-disabled={disabled || undefined}
          value={typeof value === "string" ? value : ""}
          onFocus={focusField}
          onChange={(e) => onAnswer(e.target.value)}
          placeholder="Type your answer"
          aria-labelledby={labelId}
        />
      )}
      {/* The error opens its own row instead of appearing at full height: the
          row's growth is one grid change, so the questions below glide to
          their new place without the page being measured and projected. */}
      <SlideCollapse show={Boolean(error)} axis="y" gap="0.75rem">
        <InlineError>{error}</InlineError>
      </SlideCollapse>
    </fieldset>
  );
}

/** Question types answered in a one-line text box (or a few lines, when the owner turns that on). */
const TEXT_TYPES = new Set(["short_text", "email", "phone", "url", "password"]);

/**
 * Send one file or drawn image to lunad and return the name it stored it
 * under, which is what the answer holds.
 * @param {string} token
 * @param {string | undefined} sharePassword
 * @param {string} questionId  The question this file answers; lunad checks its rules.
 * @param {File | Blob} file
 * @returns {Promise<string>}
 */
async function uploadAnswerFile(token, sharePassword, questionId, file) {
  const body = new FormData();
  body.append("question_id", questionId);
  body.append("file", file, /** @type {File} */ (file).name || "signature.png");
  const headers = withCsrfHeaders("POST");
  setSharePassword(headers, sharePassword);
  const res = await fetch(`/s/${encodeURIComponent(token)}/respond-file`, {
    method: "POST",
    headers,
    body,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.name) {
    throw new Error((data && data.error) || "Luna couldn't attach that file. Try again.");
  }
  return data.name;
}

/** Dropdown value for the Other entry — never stored as an answer. */
const OTHER_VALUE = "\u0000other";

QuestionField.propTypes = {
  question: PropTypes.object.isRequired,
  value: PropTypes.any,
  error: PropTypes.string,
  token: PropTypes.string.isRequired,
  sharePassword: PropTypes.string,
  onAnswer: PropTypes.func.isRequired,
  onUploadBusy: PropTypes.func,
  disabled: PropTypes.bool,
  payment: PropTypes.object,
};
