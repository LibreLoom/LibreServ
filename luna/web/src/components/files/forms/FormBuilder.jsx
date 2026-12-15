import { Suspense, createContext, memo, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, MotionConfig, motion as Motion } from "motion/react";
import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  GripVertical,
  ImagePlus,
  ListChecks,
  Pencil,
  Plus,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import { motionIsInstant } from "@libreloom/ui/lib/motionPreference.js";
import { CollabDocSync } from "../collabDocSync.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CardButton from "@libreloom/ui/components/ui/CardButton.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import ShareSheet from "../../share/ShareSheet.jsx";
import EditorLoadingScreen from "../EditorLoadingScreen.jsx";
import FormBehaviorSettings from "./FormBehaviorSettings.jsx";
import PaymentKeyCard from "./PaymentKeyCard.jsx";
import PaymentOptions from "./options/PaymentOptions.jsx";
import FormResponses from "./FormResponses.jsx";
import LayoutBlockCard, { WidthToggle } from "./LayoutBlockCard.jsx";
import LogicEditor from "./LogicEditor.jsx";
import RoutesEditor from "./RoutesEditor.jsx";
import SectionCard from "./SectionCard.jsx";
import VariablesEditor from "./VariablesEditor.jsx";
import SlidePages from "../../common/SlidePages.jsx";
import FormInput from "../../common/forms/FormInput.jsx";
import FileBrowser from "../FileBrowser.jsx";
import FileOptions from "./options/FileOptions.jsx";
import GeneralOptions from "./options/GeneralOptions.jsx";
import MatrixOptions from "./options/MatrixOptions.jsx";
import ScaleOptions from "./options/ScaleOptions.jsx";
import TextOptions from "./options/TextOptions.jsx";
import {
  ADDABLE_GROUPS,
  answerOptions,
  defaultConfig,
  hasEditableOptions,
  isGeneratedType,
  isImageFileName,
  isInputType,
  isSectionType,
  QUESTION_TYPES,
  scaleRange,
  typeInfo,
  DEFAULT_THANK_YOU,
} from "./questionTypes.js";
import { apiErrorMessage } from "../../../lib/api.js";
import { NEVER_PREFILL } from "../../../lib/formPrefill.js";
import lazyWithPreload from "../../../lib/lazyWithPreload.js";
import { CAP } from "../../../lib/access.js";
import {
  latestResponses,
  newQuestionId,
  newVariableId,
  parseFormDocument,
  writeFormSeen,
} from "../../../lib/formDocument.js";
import {
  addFormOption,
  addFormQuestion,
  addFormVariable,
  formCollabAdapter,
  moveFormQuestion,
  observeForm,
  patchFormQuestion,
  patchFormVariable,
  removeFormOption,
  removeFormQuestion,
  removeFormVariable,
  repairQuestionIds,
  seedFormSnapshot,
  setFormDescription,
  setFormOptionLabel,
  setFormOptions,
  setFormSetting,
  setFormTitle,
} from "../../../lib/formYDoc.js";
import { fileSourceScope, requireOk, useFileSource } from "../../../lib/fileSource.jsx";
import { parseFormula } from "../../../lib/formFormula.js";
import { parentPath } from "../../../lib/paths.js";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

// Autosave mirrors TextFileEditor: fire once typing pauses for
// AUTOSAVE_IDLE_MS, never let unsaved work age past AUTOSAVE_MAX_MS during
// continuous editing, and back off AUTOSAVE_RETRY_MS after a failed save.
const AUTOSAVE_IDLE_MS = 2_000;
const AUTOSAVE_MAX_MS = 15_000;
const AUTOSAVE_RETRY_MS = 5_000;
const AUTOSAVE_TICK_MS = 250;
const HYDRATE_TIMEOUT_MS = 10_000;

/** One page of the Responses tab. The summary covers every page at once. */
const RESPONSES_PAGE_SIZE = 100;
const EMPTY_LIST = [];
const SqliteEditor = lazyWithPreload(() => import("./sqlite/SqliteEditor.jsx"));

/**
 * Type menus (the card's type picker and "Add a question") draw the same
 * groups from the registry: one entry per type, the group title on its first.
 */
// Payment stays out of ADDABLE_GROUPS until the responder flow and lunad verification exist, so
// only a question that is already a payment (a form from another build) shows it, to keep its label.
const PAYMENT_GROUP = { title: "Payment", types: ["payment"] };

/** @param {boolean} includePayment */
function menuOptionsFor(includePayment) {
  const groups = includePayment ? [...ADDABLE_GROUPS, PAYMENT_GROUP] : ADDABLE_GROUPS;
  return groups.flatMap((group) =>
    group.types.map((id, i) => ({
      value: id,
      label: QUESTION_TYPES[id].label,
      icon: QUESTION_TYPES[id].icon,
      group: i === 0 ? group.title : undefined,
    })),
  );
}
const TYPE_MENU_OPTIONS = menuOptionsFor(false);
const TYPE_MENU_OPTIONS_WITH_PAYMENT = menuOptionsFor(true);

/** The form's own route for its Stripe key: the member API, or the link's twin for a guest. */
function paymentKeyUrl(source, driveId, path) {
  const params = new URLSearchParams();
  if (source.guest) {
    if (!source.isFile && path) params.set("path", path);
    const q = params.toString();
    return `/s/${source.token}/payment-key${q ? `?${q}` : ""}`;
  }
  params.set("drive_id", driveId);
  params.set("path", path);
  return `/api/v1/forms/payment-key?${params.toString()}`;
}

/** Every per-type setting, cleared when a question changes to a type that does not keep its options. */
const CLEARED_CONFIG = {
  options: null,
  rows: null,
  columns: null,
  routes: null,
  allowOther: null,
  min: null,
  max: null,
  step: null,
  minLabel: null,
  maxLabel: null,
  placeholder: null,
  mask: null,
  maxLength: null,
  multiline: null,
  shuffle: null,
  maxFiles: null,
  maxFileMb: null,
  allowedFiles: null,
  amountMode: null,
  amountMinor: null,
  amountFormula: null,
  currency: null,
  publishableKey: null,
};

/** Types whose settings are the text options: placeholder, length limit, format. */
const TEXT_OPTION_TYPES = new Set(["short_text", "long_text", "phone", "url", "email", "password"]);

/** Settings that carry over when a question moves between text types. */
const TEXT_CARRY_KEYS = ["placeholder", "maxLength"];

/** Cards and options spring into place; shared so everything moves alike. */
/** @type {import("motion/react").Transition} */
/** @type {[number, number, number, number]} */
const ENTER_EASE = [0.05, 0.7, 0.1, 1];
/** @type {[number, number, number, number]} */
const EXIT_EASE = [0.3, 0, 0.8, 0.15];
const SPRING = { duration: 0.25, ease: ENTER_EASE };
const CARD_ENTER = { opacity: 0, scale: 0.97 };
const CARD_SHOWN = { opacity: 1, scale: 1 };
const CARD_EXIT = { opacity: 0, scale: 0.94, transition: { duration: 0.15, ease: EXIT_EASE } };
const ROW_ENTER = { opacity: 0, height: 0, y: -6 };
const ROW_SHOWN = { opacity: 1, height: "auto", y: 0 };
const ROW_EXIT = { opacity: 0, height: 0, transition: { duration: 0.15, ease: EXIT_EASE } };

/**
 * How many answerable questions the form has. It changes whenever a question
 * is added or removed, so it lives in a context the "3 of 12" chip reads: a
 * prop on every card would rebuild all of them for one new question.
 * @type {import("react").Context<number>}
 */
const QuestionTotalContext = createContext(0);

/**
 * Fullscreen WYSIWYG form builder — the `.lunaform` editor. Mounts inside
 * FullscreenEditorFrame and plugs into its save contract like TextFileEditor:
 * registers an upload thunk once the document is loaded and reports dirty
 * state so the frame's guard modal, Save button, and autosave tick all work.
 *
 * Questions live in a shared Y.Doc (see formYDoc). The file on the drive is
 * still the JSON envelope, so fields from a newer Luna version round-trip.
 *
 * @param {{
 *   driveId: string,
 *   path: string,
 *   name: string,
 *   canWrite?: boolean,
 *   onSaved?: () => void,
 *   onRegisterSave: (save: (() => Promise<unknown>) | null, recovery?: { download?: () => Promise<{ blob: Blob, filename?: string } | null> } | null) => void,
 *   onSaveStateChange: (hasUnsaved: boolean) => void,
 * }} props
 */
export default function FormBuilder(props) {
  return (
    <MotionConfig reducedMotion="user" transition={SPRING}>
      <BuilderSession key={`${props.driveId}:${props.path}`} {...props} />
    </MotionConfig>
  );
}

FormBuilder.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  name: PropTypes.string.isRequired,
  canWrite: PropTypes.bool,
  onSaved: PropTypes.func,
  onRegisterSave: PropTypes.func.isRequired,
  onSaveStateChange: PropTypes.func.isRequired,
};

/**
 * @param {{
 *   driveId: string,
 *   path: string,
 *   name: string,
 *   canWrite?: boolean,
 *   onSaved?: () => void,
 *   onRegisterSave: (save: (() => Promise<unknown>) | null, recovery?: { download?: () => Promise<{ blob: Blob, filename?: string } | null> } | null) => void,
 *   onSaveStateChange: (hasUnsaved: boolean) => void,
 * }} props
 */
function BuilderSession({
  driveId,
  path,
  name,
  canWrite = true,
  onSaved,
  onRegisterSave,
  onSaveStateChange,
}) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const source = useFileSource();
  const scope = fileSourceScope(source, driveId);
  const responsesKey = ["form-responses", scope, path];
  const summaryKey = ["form-response-summary", scope, path];
  const solo = source.collab === false;
  const canReadAnswers =
    !source.guest || ((source.capsBits ?? 0) & CAP.EDIT) === CAP.EDIT;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [doc, setDoc] = useState(/** @type {any} */ (null));
  /** Canonical JSON on the drive — the dirty baseline. */
  const [baseline, setBaseline] = useState(/** @type {string | null} */ (null));
  const [tab, setTab] = useState(/** @type {"questions" | "responses"} */ ("questions"));
  /** First response shown on the page; the query key follows it. */
  const [pageOffset, setPageOffset] = useState(0);
  const [responsesRefresh, setResponsesRefresh] = useState(0);
  const [dbEditor, setDbEditor] = useState(
    /** @type {null | { bytes: Uint8Array, revision: number }} */ (null),
  );
  const [dbOpening, setDbOpening] = useState(false);
  /** Live tab state for the socket callback, which is created once. */
  const responsesViewRef = useRef({ open: false, offset: 0 });
  const tabScrollRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  // "sheet" opens the Sharing sheet; "link" goes straight to a new responses link.
  const [sharing, setSharing] = useState(/** @type {false | "sheet" | "link"} */ (false));
  const [peers, setPeers] = useState(/** @type {import("../collabDocSync.js").PeerInfo[]} */ ([]));
  const [connStatus, setConnStatus] = useState(solo ? "open" : "connecting");
  const [focusHere, setFocusHere] = useState(/** @type {{ id: string, name: string, color: string }[]} */ ([]));
  /** Pending warn-and-allow confirmation for edits that touch answered data. */
  const [confirm, setConfirm] = useState(/** @type {null | { title: string, message: string, run: () => void }} */ (null));
  const [pickingImageFor, setPickingImageFor] = useState(/** @type {string | null} */ (null));
  /** The question that was just added — its label takes focus. */
  const [focusNewId, setFocusNewId] = useState("");
  const syncRef = useRef(/** @type {CollabDocSync | null} */ (null));

  const [sync] = useState(
    () =>
      new CollabDocSync({
        driveId,
        path,
        solo,
        adapter: formCollabAdapter(),
        onPeers: (next) => setPeers(next),
        onStatus: (status) => setConnStatus(status),
        onPeerSaved: () => {
          const session = syncRef.current;
          if (session) setBaseline(session.serialize());
        },
        // Someone answered: refresh only what the person is looking at. With
        // the Responses tab closed there is nothing to refresh — the first
        // open fetches the current page and summary.
        onFormResponse: () => {
          // The aggregate stays fresh even on the Questions tab: it drives
          // the "people have answered this" guard. The page itself is only
          // refreshed while someone is looking at it.
          queryClient.invalidateQueries({ queryKey: summaryKey });
          queryClient.invalidateQueries({ queryKey: ["form-usage", scope, path] });
          const view = responsesViewRef.current;
          // The filtered Responses list owns its own fetch, so a round bump
          // is what makes a live answer appear there too.
          setResponsesRefresh((round) => round + 1);
          if (!view.open) return;
          queryClient.invalidateQueries({
            queryKey: [...responsesKey, view.offset],
          });
        },
      }),
  );
  syncRef.current = sync;
  responsesViewRef.current = {
    open: canReadAnswers && tab === "responses",
    offset: pageOffset,
  };

  const responsesQuery = useQuery({
    queryKey: [...responsesKey, pageOffset],
    queryFn: () =>
      source.formAnswers(driveId, path, { offset: pageOffset, limit: RESPONSES_PAGE_SIZE }),
    enabled: tab === "responses" && canReadAnswers,
    staleTime: 15_000,
    refetchInterval: tab === "responses" ? 15_000 : false,
  });
  const summaryQuery = useQuery({
    queryKey: summaryKey,
    queryFn: () => source.formSummary(driveId, path),
    // The aggregate is cheap and also powers the "people have answered
    // this" guard while the Questions tab is open. The full page list stays
    // lazy; only the summary is fetched outside Responses.
    enabled: canReadAnswers && typeof source.formSummary === "function",
    staleTime: 15_000,
    refetchInterval: tab === "responses" ? 15_000 : false,
  });
  const usageQuery = useQuery({
    queryKey: ["form-usage", scope, path],
    queryFn: () => source.formUsage(driveId, path),
    enabled: !loading && !error && typeof source.formUsage === "function",
    staleTime: 30_000,
  });
  const usage = usageQuery.data;
  async function openDatabase() {
    if (!source.formSqlite || dbOpening) return;
    setDbOpening(true);
    try {
      const [database] = await Promise.all([
        source.formSqlite(driveId, path),
        SqliteEditor.preload(),
      ]);
      setDbEditor(database);
    } catch (err) {
      addToast({
        type: "error",
        message: "Couldn't open the answers database",
        description: apiErrorMessage(err, "Try again in a moment."),
      });
    } finally {
      setDbOpening(false);
    }
  }

  const answers = responsesQuery.data;
  const responseRows = answers?.responses;
  const responses = useMemo(
    () => Array.isArray(responseRows) ? latestResponses(responseRows) : EMPTY_LIST,
    [responseRows],
  );
  const summary = summaryQuery.data;
  const answersNotice = typeof answers?.notice === "string" ? answers.notice : "";
  const totalResponses =
    typeof answers?.total === "number" ? answers.total : (summary?.total ?? responses.length);
  const nextOffset =
    typeof answers?.next_offset === "number" ? answers.next_offset : null;
  /** Summary totals cover every page; the loaded rows fill in for guests. */
  const questionSummaries = summary?.questions;
  const summaryById = useMemo(
    () => new Map((Array.isArray(questionSummaries) ? questionSummaries : EMPTY_LIST).map((q) => [q.id, q])),
    [questionSummaries],
  );
  /** Question ids that already have answers — editing those warns first. */
  const answeredIds = useMemo(() => {
    const ids = new Set();
    for (const rec of responses) {
      const recAnswers = rec && typeof rec.answers === "object" ? rec.answers : null;
      for (const id of Object.keys(recAnswers || {})) ids.add(id);
    }
    for (const entry of summaryById.values()) {
      if (entry.answered > 0) ids.add(entry.id);
    }
    return ids;
  }, [responses, summaryById]);

  // Autosave bookkeeping — mirrors TextFileEditor.
  const baselineRef = useRef(/** @type {string | null} */ (null));
  baselineRef.current = baseline;
  const lastEditRef = useRef(0);
  const dirtySinceRef = useRef(0);
  const lastSaveAttemptRef = useRef(0);
  const savingRef = useRef(false);

  useEffect(() => {
    if (tab !== "responses" || !responsesQuery.data) return;
    // The total covers every page, so the "new" badge counts responses, not
    // rows that happen to be on this page.
    writeFormSeen(scope, path, totalResponses);
  }, [tab, scope, path, totalResponses, responsesQuery.data]);

  useEffect(() => {
    let cancelled = false;
    const hydration = new AbortController();
    let repaired = false;
    const snapshot = observeForm(sync.ydoc);
    // Seeding can wait for the hub's welcome, so repair once the doc has content.
    const repairOnce = () => {
      if (repaired || !canWrite || !sync.hydrated) return;
      repaired = true;
      repairQuestionIds(sync.ydoc, newQuestionId);
    };
    /** @param {Uint8Array} _update @param {unknown} _origin @param {unknown} _doc @param {{ local?: boolean }} tr */
    const pull = (_update, _origin, _doc, tr) => {
      repairOnce();
      setDoc(snapshot.read());
      // Only our own typing holds autosave back — a peer's edits must not
      // keep pushing our save later.
      if (tr?.local) lastEditRef.current = Date.now();
    };
    const onAware = () => {
      const localId = sync.ydoc.clientID;
      /** @type {{ id: string, name: string, color: string }[]} */
      const here = [];
      for (const [clientId, state] of sync.awareness.getStates()) {
        if (clientId === localId) continue;
        const id = state?.questionId;
        if (typeof id !== "string" || !id) continue;
        const peerName = state?.user?.name;
        const peerColor = state?.user?.color;
        here.push({
          id,
          name: typeof peerName === "string" && peerName ? peerName : "Someone",
          color: typeof peerColor === "string" && peerColor ? peerColor : "var(--accent)",
        });
      }
      setFocusHere(here);
    };
    sync.ydoc.on("update", pull);
    sync.awareness.on("change", onAware);
    sync.connect();

    (async () => {
      try {
        const text = typeof source.fetchText === "function"
          ? await source.fetchText(driveId, path, hydration.signal)
          : await (async () => {
              const res = await source.fetch(source.contentHref(driveId, path), { signal: hydration.signal });
              await requireOk(res, "Luna couldn't open this form.");
              return res.text();
            })();
        if (cancelled) return;
        const parsed = parseFormDocument(text);
        if (!parsed.ok) {
          setError(parsed.error || "Luna couldn't read this form.");
          return;
        }
        // Baseline is the canonical snapshot, so opening a form is not a
        // save even when key order in the file differs.
        setBaseline(seedFormSnapshot(text));
        sync.adoptContent(text);
        const ready = await sync.waitForHydration(HYDRATE_TIMEOUT_MS, hydration.signal);
        if (cancelled) return;
        // Questions sharing an id would share every answer; give each its
        // own before anyone fills the form in again.
        if (ready) repairOnce();
        const next = ready ? snapshot.read() : null;
        if (!next) {
          setError("Luna couldn't open this form. Close it and try again.");
          return;
        }
        setDoc(next);
      } catch (err) {
        if (!cancelled) {
          setError(apiErrorMessage(err, "Luna couldn't open this form. Try downloading it."));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      hydration.abort();
      sync.ydoc.off("update", pull);
      sync.awareness.off("change", onAware);
      snapshot.dispose();
      sync.disconnect();
    };
  }, [sync, driveId, path, source, canWrite]);

  const isDirty =
    canWrite && sync.hydrated && baseline != null && sync.serialize() !== baseline;
  // Both ways: undoing back to what's saved clears the unsaved mark.
  useEffect(() => {
    onSaveStateChange(isDirty);
  }, [isDirty, onSaveStateChange]);

  const save = useCallback(async () => {
    const session = syncRef.current;
    if (!session || !session.hydrated || !canWrite || savingRef.current) return false;
    const body = session.serialize();
    if (!body) return false;
    savingRef.current = true;
    try {
      await source.saveFile(
        driveId,
        path,
        name,
        new Blob([body], { type: "application/json" }),
      );
      setBaseline(body);
      session.notifySaved(body.length);
      onSaved?.();
      onSaveStateChange(false);
      return true;
    } finally {
      savingRef.current = false;
    }
  }, [source, canWrite, driveId, path, name, onSaved, onSaveStateChange]);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    if (loading || error || !canWrite) return undefined;
    const id = setInterval(() => {
      const session = syncRef.current;
      const now = Date.now();
      const dirty =
        session != null &&
        session.hydrated &&
        baselineRef.current != null &&
        session.serialize() !== baselineRef.current;
      if (!dirty) {
        dirtySinceRef.current = 0;
        return;
      }
      if (!dirtySinceRef.current) dirtySinceRef.current = now;
      if (savingRef.current) return;
      if (now - lastSaveAttemptRef.current < AUTOSAVE_RETRY_MS) return;
      const idle = now - lastEditRef.current;
      const stale = now - dirtySinceRef.current;
      if (idle >= AUTOSAVE_IDLE_MS || stale >= AUTOSAVE_MAX_MS) {
        lastSaveAttemptRef.current = now;
        saveRef.current?.().catch(() => {
          // keep editing; the tick retries after AUTOSAVE_RETRY_MS
        });
      }
    }, AUTOSAVE_TICK_MS);
    return () => clearInterval(id);
  }, [loading, error, canWrite]);

  // Register the save thunk once the document is up — same "no session, no
  // save" contract as the text editor.
  useEffect(() => {
    if (loading || error || !canWrite) return undefined;
    onRegisterSave(save, {
      download: async () => {
        const body = syncRef.current?.serialize();
        if (!body) throw new Error("Nothing to download yet.");
        return { blob: new Blob([body], { type: "application/json" }), filename: name };
      },
    });
    return () => onRegisterSave(null);
  }, [loading, error, canWrite, save, name, onRegisterSave]);

  /** Local edit. Viewers never write — the hub would reject the op. */
  function edit(apply) {
    if (!canWrite) return undefined;
    return apply(sync.ydoc);
  }

  function setSetting(key, value) {
    edit((ydoc) => setFormSetting(ydoc, key, value));
  }

  function updateQuestion(id, patch) {
    edit((ydoc) => patchFormQuestion(ydoc, id, patch));
  }

  function focusQuestion(id) {
    sync.awareness.setLocalStateField("questionId", id || null);
  }

  /** Warn-and-allow: a change that touches answered questions confirms first. */
  function guardedChange(questionId, title, message, apply) {
    if (answeredIds.has(questionId)) {
      setConfirm({ title, message, run: apply });
    } else {
      apply();
    }
  }

  function addQuestion(type) {
    const id = newQuestionId();
    edit((ydoc) => addFormQuestion(ydoc, {
      v: 1,
      id,
      type,
      label: "",
      required: false,
      config: defaultConfig(type),
    }));
    setFocusNewId(id);
  }

  function addVariable() {
    edit((ydoc) => addFormVariable(ydoc, { id: newVariableId(), name: "", expression: "" }));
  }

  function patchVariable(id, patch) {
    edit((ydoc) => patchFormVariable(ydoc, id, patch));
  }

  function removeVariable(id) {
    edit((ydoc) => removeFormVariable(ydoc, id));
  }

  function removeQuestion(question) {
    const run = () => {
      const removed = edit((ydoc) => removeFormQuestion(ydoc, question.id));
      if (!removed) return;
      addToast({
        type: "success",
        message: "Question removed",
        action: {
          label: "Undo",
          onClick: () => edit((ydoc) => addFormQuestion(ydoc, removed.question, removed.index)),
        },
      });
    };
    guardedChange(
      question.id,
      "Remove this question?",
      "People have already answered it. Their answers stay in the results.",
      run,
    );
  }

  function changeType(question, type) {
    if (type === question.type) return;
    const keepsOptions = hasEditableOptions(question.type) && hasEditableOptions(type);
    guardedChange(
      question.id,
      "Change the question type?",
      "People have already answered this question. Their answers stay in the results, but may not match the new type.",
      () => edit((ydoc) => ydoc.transact(() => {
        // Choices <-> checkboxes <-> dropdown keep the options people wrote.
        if (keepsOptions) {
          // A ranking has no "Other" entry, so that setting goes when the type becomes one.
          patchFormQuestion(ydoc, question.id, {
            type,
            ...(typeInfo(type).noOther ? { config: { allowOther: null, routes: null } } : {}),
          });
          return;
        }
        // Every setting of the old type goes. Text types share a placeholder and
        // a length limit, so those two carry over; the rest comes from the new type's defaults.
        const carried = {};
        if (TEXT_OPTION_TYPES.has(type)) {
          for (const key of TEXT_CARRY_KEYS) {
            const value = question.config?.[key];
            if (value !== undefined && value !== null && value !== "") carried[key] = value;
          }
        }
        patchFormQuestion(ydoc, question.id, { type, config: CLEARED_CONFIG });
        const { options, rows, columns, ...scalars } = defaultConfig(type);
        if (Array.isArray(options)) setFormOptions(ydoc, question.id, options);
        if (Array.isArray(rows)) setFormOptions(ydoc, question.id, rows, "rows");
        if (Array.isArray(columns)) setFormOptions(ydoc, question.id, columns, "columns");
        const config = { ...scalars, ...carried };
        if (Object.keys(config).length > 0) patchFormQuestion(ydoc, question.id, { config });
      })),
    );
  }

  function moveQuestion(from, to) {
    if (to < 0 || from === to) return;
    edit((ydoc) => moveFormQuestion(ydoc, from, to));
  }

  // Question drag: a window pointer gesture owned by the list.
  //
  // Motion's Reorder mounts drag controls on every item and each one measures
  // the scroll container: fifteen cards cost 74ms of the task that opened the
  // builder. Here the card under the finger translates with the pointer and
  // the new position is chosen on release from the card midpoints measured at
  // drag start, so opening the builder touches no drag machinery at all.
  const [draggingId, setDraggingId] = useState(/** @type {string | null} */ (null));
  const dragRef = useRef(/** @type {null | {
   *   id: string, startY: number, startIndex: number, dy: number,
   *   el: HTMLElement,
   *   cards: { id: string | null, rect: DOMRect, el: HTMLElement }[],
   * }} */ (null));

  function onQuestionDragMove(event) {
    const drag = dragRef.current;
    if (!drag) return;
    drag.dy = event.clientY - drag.startY;
    drag.el.style.translate = `0 ${drag.dy}px`;
  }

  function endQuestionDrag() {
    const drag = dragRef.current;
    if (!drag) return;
    window.removeEventListener("pointermove", onQuestionDragMove);
    drag.el.style.translate = "";
    const dragged = drag.cards[drag.startIndex];
    const moved = { top: dragged.rect.top + drag.dy, bottom: dragged.rect.bottom + drag.dy };
    // Overlap, not midpoints: a card reorders once it covers 30% of the one
    // it is passing. Midpoint crossing needs half of both cards' heights,
    // which reads as "nothing happened" for a normal drag.
    const passed = (rect) =>
      Math.min(moved.bottom, rect.bottom) - Math.max(moved.top, rect.top) >
      Math.min(dragged.rect.height, rect.height) * 0.3;
    let to = drag.startIndex;
    if (drag.dy > 0) {
      for (let i = drag.startIndex + 1; i < drag.cards.length && passed(drag.cards[i].rect); i += 1) to = i;
    } else if (drag.dy < 0) {
      for (let i = drag.startIndex - 1; i >= 0 && passed(drag.cards[i].rect); i -= 1) to = i;
    }
    dragRef.current = null;
    setDraggingId(null);
    if (to !== drag.startIndex) {
      haptic("medium");
      moveQuestion(drag.startIndex, to);
    }
  }

  function beginQuestionDrag(event, id) {
    if (!canWrite) return;
    const list = event.currentTarget.closest("[data-question-list]");
    if (!list) return;
    const cards = Array.from(list.querySelectorAll("[data-question-id]")).map((el) => ({
      id: el.getAttribute("data-question-id"),
      el,
      rect: el.getBoundingClientRect(),
    }));
    const startIndex = cards.findIndex((card) => card.id === id);
    if (startIndex < 0) return;
    dragRef.current = {
      id,
      startY: event.clientY,
      startIndex,
      dy: 0,
      el: cards[startIndex].el,
      cards,
    };
    setDraggingId(id);
    haptic("rigid");
    window.addEventListener("pointermove", onQuestionDragMove);
    window.addEventListener("pointerup", endQuestionDrag, { once: true });
    window.addEventListener("pointercancel", endQuestionDrag, { once: true });
  }

  const peerNames = peers.map((p) => p.username).filter(Boolean).join(", ");
  const connNote = solo
    ? ""
    : connStatus === "open"
      ? peers.length > 0
        ? `Editing together: ${peerNames}`
        : ""
      : connStatus === "connecting" || connStatus === "reconnecting"
        ? "Connecting…"
        : "Offline. Keep this tab open. Luna saves your changes when the connection comes back.";

  const questions = Array.isArray(doc?.questions) ? doc.questions : EMPTY_LIST;
  const settings = doc?.settings || {};
  /** Ids of every payment question; only the first one counts. */
  const paymentIds = useMemo(() => questions.filter((q) => q.type === "payment").map((q) => q.id), [questions]);
  /** The saved Stripe key's state, or null until lunad has answered. The key itself never comes back. */
  const [keyStatus, setKeyStatus] = useState(/** @type {null | { saved: boolean, mode: "test" | "live" | null }} */ (null));
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState("");
  useEffect(() => {
    if (loading || error) return undefined;
    const ctl = new AbortController();
    (async () => {
      try {
        const res = await source.fetch(paymentKeyUrl(source, driveId, path), { signal: ctl.signal });
        if (!res.ok) return;
        const data = await res.json();
        if (!ctl.signal.aborted) setKeyStatus({ saved: Boolean(data.saved), mode: data.mode ?? null });
      } catch {
        // No status: the card stays hidden rather than claiming "Not saved".
      }
    })();
    return () => ctl.abort();
  }, [loading, error, source, driveId, path]);

  async function saveStripeKey(key) {
    if (!canWrite) return false;
    setKeySaving(true);
    setKeyError("");
    try {
      const res = await source.fetch(paymentKeyUrl(source, driveId, path), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key }),
      });
      await requireOk(res, "Luna couldn't save the Stripe key.");
      const data = await res.json();
      setKeyStatus({ saved: Boolean(data.saved), mode: data.mode ?? null });
      addToast({ type: "success", message: "Stripe key saved." });
      return true;
    } catch (err) {
      setKeyError(err?.message || "Luna couldn't save the Stripe key.");
      return false;
    } finally {
      setKeySaving(false);
    }
  }

  async function removeStripeKey() {
    if (!canWrite) return;
    setKeySaving(true);
    setKeyError("");
    try {
      const res = await source.fetch(paymentKeyUrl(source, driveId, path), { method: "DELETE" });
      await requireOk(res, "Luna couldn't remove the Stripe key.");
      setKeyStatus({ saved: false, mode: null });
      addToast({ type: "success", message: "Stripe key removed." });
    } catch (err) {
      setKeyError(err?.message || "Luna couldn't remove the Stripe key.");
    } finally {
      setKeySaving(false);
    }
  }
  const byId = useMemo(() => new Map(questions.map((question, index) => [question.id, { question, index }])), [questions]);
  /** Every section in the form, for the pickers that name one. */
  const sectionList = useMemo(
    () => questions.filter((q) => q.type === "section").map((q) => ({ id: q.id, label: q.label?.trim() || "Untitled section" })),
    [questions],
  );
  /** Calculated values, offered as condition sources next to the questions. */
  const docVariables = doc?.variables;
  const variableList = useMemo(
    () => (Array.isArray(docVariables) ? docVariables : EMPTY_LIST).map((v) => ({ id: v.id, name: v.name?.trim() || "Untitled value" })),
    [docVariables],
  );
  /** Only answers can feed a formula, so layout blocks and sections are left out. */
  const answerQuestions = useMemo(
    () => questions.filter((q) => isInputType(q.type)),
    [questions],
  );
  const orderedIds = useMemo(() => Array.from(byId.keys()), [byId]);


  // Mount the cards progressively (a screen at a time) on first paint: a
  // 14-question form mounted all of them in one 176ms commit, straight over
  // the entrance animation. The first screenful paints at once, then four
  // more per painted frame, so no commit exceeds the budget and the page is
  // complete within about 80ms. Later changes (add, remove, drag) are not
  // paced: once every card is on screen the limit is the list length.
  const [cardLimit, setCardLimit] = useState(FIRST_CARDS);
  // A ref, not state: the reveal finishing must not add a render of its own.
  const revealDone = useRef(false);
  useEffect(() => {
    if (revealDone.current) return undefined;
    // Nothing loaded yet (the document arrives a frame or two later): stay
    // un-revealed so the first real list is paced too.
    if (orderedIds.length === 0) return undefined;
    const frame = requestAnimationFrame(() => {
      startTransition(() => {
        setCardLimit((limit) => {
          const next = Math.min(orderedIds.length, limit + FIRST_CARDS);
          if (next >= orderedIds.length) revealDone.current = true;
          return next;
        });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [cardLimit, orderedIds.length]);
  const shownIds = revealDone.current ? orderedIds : orderedIds.slice(0, cardLimit);
  /**
   * Page numbers for sections and question numbers for inputs, counted in the
   * order items show (live while a card is dragged). Layout blocks take no number.
   */
  const numbering = useMemo(() => {
    const pages = new Map();
    const numbers = new Map();
    let page = 0;
    let input = 0;
    for (const id of orderedIds) {
      const type = byId.get(id)?.question.type;
      if (isSectionType(type)) {
        page += 1;
        pages.set(id, page);
      } else if (isInputType(type)) {
        input += 1;
        numbers.set(id, input);
      }
    }
    return { pages, numbers, inputTotal: input };
  }, [orderedIds, byId]);
  const watchersById = useMemo(() => {
    const groups = new Map();
    for (const person of focusHere) {
      const group = groups.get(person.id);
      if (group) group.push(person);
      else groups.set(person.id, [person]);
    }
    return groups;
  }, [focusHere]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-secondary/15 px-3">
        <SegmentedControl
          options={
            canReadAnswers
              ? [
                  { value: "questions", label: "Questions", icon: Pencil },
                  {
                    value: "responses",
                    label: `Responses${totalResponses ? ` (${totalResponses})` : ""}`,
                    icon: ListChecks,
                  },
                ]
              : [{ value: "questions", label: "Questions", icon: Pencil }]
          }
          value={canReadAnswers ? tab : "questions"}
          onChange={(v) => {
            setTab(v === "responses" ? "responses" : "questions");
          }}
          surface="primary"
          aria-label="Form section"
        />
        <div className="flex min-w-0 items-center gap-1">
          {peers.length > 0 && (
            <span
              className="mr-1 flex items-center"
              role="img"
              aria-label={`Also editing: ${peerNames}`}
              title={`Also editing: ${peerNames}`}
            >
              {peers.slice(0, 5).map((peer) => (
                <span
                  key={peer.peer_id}
                  className="-ml-1.5 flex h-6 w-6 items-center justify-center rounded-full surface-primary text-[0.65rem] ring-2 ring-primary first:ml-0"
                  style={{ outline: `2px solid ${peer.color}`, outlineOffset: "-2px" }}
                  aria-hidden="true"
                >
                  {String(peer.username || "?").slice(0, 1).toUpperCase()}
                </span>
              ))}
            </span>
          )}
          {!canWrite ? <Pill variant="muted">Read only</Pill> : null}
          {!source.guest && (
            <Button
              variant="ghost"
              surface="primary"
              size="iconSm"
              smoothResize={false}
              aria-label="Share this form"
              tooltip="Share this form"
              onClick={() => setSharing("sheet")}
            >
              <Share size={ICON_SIZE.md} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {connNote ? (
        <p className="m-late truncate border-b border-secondary/15 px-3 py-1 text-xs" role="status">
          {connNote}
        </p>
      ) : null}
      <div ref={tabScrollRef} className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {loading || (!error && !doc) ? (
          <EditorLoadingScreen label={`Opening ${name}`} />
        ) : error ? (
          <div className="p-4"><PageNotice variant="error">{error}</PageNotice></div>
        ) : (
          // Responses sits right of Questions, as in the tab bar.
          <SlidePages
            pageKey={tab}
            position={tab === "responses" ? 1 : 0}
            scrollRef={tabScrollRef}
            className="min-h-full"
            innerClassName="min-h-full"
          >
              {canReadAnswers && tab === "responses" ? (
                <FormResponses
                  driveId={driveId}
                  formPath={path}
                  questions={questions}
                  responses={responses}
                  total={totalResponses}
                  offset={pageOffset}
                  pageSize={RESPONSES_PAGE_SIZE}
                  nextOffset={nextOffset}
                  summary={summary}
                  summaryLoading={summaryQuery.isLoading && !summary}
                  summaryError={
                    summaryQuery.isError
                      ? apiErrorMessage(summaryQuery.error, "Luna couldn't load the totals.")
                      : ""
                  }
                  notice={answersNotice}
                  loading={responsesQuery.isLoading}
                  paging={responsesQuery.isFetching && !responsesQuery.isLoading}
                  error={responsesQuery.isError
                    ? apiErrorMessage(responsesQuery.error, "Luna couldn't load the answers. Try again.")
                    : null}
                  canDelete={canWrite}
                  canOpenDatabase={Boolean(source.formSqlite)}
                  openingDatabase={dbOpening}
                  onOpenDatabase={openDatabase}
                  onPageChange={setPageOffset}
                  refreshRound={responsesRefresh}
                  onRefresh={() => {
                    setResponsesRefresh((round) => round + 1);
                    queryClient.invalidateQueries({
                      queryKey: [...responsesKey, pageOffset],
                    });
                    queryClient.invalidateQueries({ queryKey: summaryKey });
                  }}
                  onDeleteResponse={async (id) => {
                    await source.deleteFormResponse(driveId, path, id);
                    queryClient.invalidateQueries({ queryKey: ["form-response-count", scope, path] });
                    queryClient.invalidateQueries({ queryKey: ["form-usage", scope, path] });
                    await Promise.all([
                      queryClient.invalidateQueries({ queryKey: responsesKey }),
                      queryClient.invalidateQueries({ queryKey: summaryKey }),
                    ]);
                  }}
                  onDeleteResponses={
                    source.deleteFormResponses
                      ? async (ids) => {
                          const result = await source.deleteFormResponses(driveId, path, ids);
                          queryClient.invalidateQueries({ queryKey: ["form-response-count", scope, path] });
                          queryClient.invalidateQueries({ queryKey: ["form-usage", scope, path] });
                          await Promise.all([
                            queryClient.invalidateQueries({ queryKey: responsesKey }),
                            queryClient.invalidateQueries({ queryKey: summaryKey }),
                          ]);
                          return result;
                        }
                      : null
                  }
                  onClearResponses={
                    source.clearFormResponses
                      ? async () => {
                          await source.clearFormResponses(driveId, path);
                          setPageOffset(0);
                          queryClient.invalidateQueries({ queryKey: ["form-response-count", scope, path] });
                          queryClient.invalidateQueries({ queryKey: ["form-usage", scope, path] });
                          await Promise.all([
                            queryClient.invalidateQueries({ queryKey: responsesKey }),
                            queryClient.invalidateQueries({ queryKey: summaryKey }),
                          ]);
                        }
                      : null
                  }
                />
              ) : (
                <div className="mx-auto w-full max-w-2xl space-y-4 p-4 sm:p-6">
                  {/* Title + description edit inline — the builder is WYSIWYG, so
                      this reads like the responder's first screen. */}
                  <div className="rounded-large-element surface-secondary p-5 space-y-3">
                    <input
                      className="w-full bg-transparent font-mono text-xl font-normal text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      value={doc?.title || ""}
                      onChange={(e) => edit((ydoc) => setFormTitle(ydoc, e.target.value))}
                      placeholder="Form title"
                      aria-label="Form title"
                      disabled={!canWrite}
                    />
                    <AutoGrowTextarea
                      className="w-full resize-none bg-transparent text-sm text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                      value={doc?.description || ""}
                      onChange={(value) => edit((ydoc) => setFormDescription(ydoc, value))}
                      placeholder="Say what this form is for (optional)"
                      aria-label="Form description"
                      disabled={!canWrite}
                    />
                  </div>

                  {questions.length === 0 ? (
                    <Motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      className="rounded-large-element border-2 border-dashed border-secondary/30 p-6 text-center"
                    >
                      <p className="font-mono text-sm text-secondary">No questions yet</p>
                      <p className="mt-1 text-sm text-secondary">
                        {canWrite
                          ? "Add your first question below. People see the form exactly as it looks here."
                          : "Nobody has added a question to this form yet."}
                      </p>
                    </Motion.div>
                  ) : null}

                  <QuestionTotalContext.Provider value={numbering.inputTotal}>
                    <div data-question-list className="space-y-4">
                      <AnimatePresence initial={false}>
                        {shownIds.map((id, position) => {
                          const entry = byId.get(id);
                          if (!entry) return null;
                          const { question, index } = entry;
                          return (
                            <MemoQuestionItem
                              key={id}
                              silent={!revealDone.current}
                              dragging={draggingId === id}
                              onGripDown={(event) => beginQuestionDrag(event, id)}
                              question={question}
                              index={position}
                              isLast={position === orderedIds.length - 1}
                              number={numbering.numbers.get(id) ?? 0}
                              pageNumber={numbering.pages.get(id) ?? 0}
                              canWrite={canWrite}
                              duplicatePayment={question.type === "payment" && paymentIds[0] !== id}
                              keySaved={keyStatus?.saved === true}
                              showQuestionIds={settings.prefillFromUrl === true}
                              autoFocus={focusNewId === id}
                              onFocused={() => setFocusNewId("")}
                              responses={responses}
                              answerSummary={summaryById.get(id) || null}
                              hasAnswers={answeredIds.has(id)}
                              sections={sectionList}
                              variables={variableList}
                              earlier={questions.slice(0, index).filter((q) => isInputType(q.type))}
                              watchers={watchersById.get(id) || EMPTY_LIST}
                              imageHref={question.image
                                ? source.formFileHref(driveId, path, question.image)
                                : ""}
                              onFocus={() => focusQuestion(id)}
                              onBlur={() => focusQuestion("")}
                              onPickImage={() => setPickingImageFor(id)}
                              onPatch={(patch) => updateQuestion(id, patch)}
                              onChangeType={(type) => changeType(question, type)}
                              onRemove={() => removeQuestion(question)}
                              onMove={(to) => moveQuestion(index, to)}
                              onAddListItem={(list) => edit((ydoc) => addFormOption(ydoc, id, "", list))}
                              onSetListLabel={(list, itemId, label) =>
                                edit((ydoc) => setFormOptionLabel(ydoc, id, itemId, label, list))}
                              onRemoveListItem={(list, itemId) =>
                                edit((ydoc) => removeFormOption(ydoc, id, itemId, list))}
                              onAddOption={() => edit((ydoc) => addFormOption(ydoc, id, ""))}
                              onSetOptionLabel={(optionId, label) =>
                                edit((ydoc) => setFormOptionLabel(ydoc, id, optionId, label))}
                              onRemoveOption={(optionId, label, picked) => {
                                const apply = () => edit((ydoc) => removeFormOption(ydoc, id, optionId));
                                if (picked) {
                                  setConfirm({
                                    title: "Remove this option?",
                                    message: `Some answers picked “${label}”. Those answers stay in the results, but people can't pick this option anymore.`,
                                    run: apply,
                                  });
                                } else {
                                  apply();
                                }
                              }}
                            />
                          );
                        })}
                      </AnimatePresence>
                    </div>
                  </QuestionTotalContext.Provider>

                  {/* No `layout` on this row: Motion's projection measures the
                      whole scroll container on mount (~40ms of the builder's
                      opening task) for a button that rarely moves. */}
                  {canWrite && (
                    <div className="flex justify-center">
                      <AddQuestionButton onAdd={addQuestion} />
                    </div>
                  )}

                  <VariablesEditor
                    variables={Array.isArray(docVariables) ? docVariables : EMPTY_LIST}
                    questions={answerQuestions}
                    canWrite={canWrite}
                    onAdd={addVariable}
                    onPatch={patchVariable}
                    onRemove={removeVariable}
                  />

                  <Motion.section
                    aria-labelledby="form-settings-title"
                    className="rounded-large-element surface-secondary p-3 space-y-3"
                  >
                    <h3
                      id="form-settings-title"
                      className="px-2 pt-1 font-mono text-base font-normal text-primary"
                    >Settings</h3>

                    {!source.guest && canWrite && (
                      <SettingsGroup title="Collect responses">
                        <SettingRow
                          title="Share this form"
                          description="Send a link so people can fill it in. Their answers show up in Responses."
                        >
                          <div className="w-full sm:w-56">
                            <CardButton
                              variant="inverted"
                              actionLabel="Collect responses"
                              icon={Share}
                              onClick={() => setSharing("link")}
                            >
                              Collect responses
                            </CardButton>
                          </div>
                        </SettingRow>
                      </SettingsGroup>
                    )}

                    <SettingsGroup title="Taking answers">
                      <Toggle
                        surface="primary"
                        label="Collecting answers"
                        description="When this is off, the link takes no new answers and no changes."
                        checked={settings.collecting !== false}
                        disabled={!canWrite}
                        onChange={(next) => setSetting("collecting", next)}
                      />
                      <SettingRow
                        htmlFor="form-close-on"
                        title="Stop taking answers after"
                        description="The form stays open through that day. Leave it empty to keep it open."
                      >
                        <FormInput
                          name="form-close-on"
                          type="date"
                          surface="primary"
                          value={settings.closeOn || ""}
                          onChange={(e) => setSetting("closeOn", e.target.value)}
                          disabled={!canWrite}
                          className="mb-0 w-48"
                        />
                      </SettingRow>
                      <SettingRow
                        htmlFor="form-max-responses"
                        title="Stop after this many answers"
                        description="Leave it empty for no count limit; the form still stops when it fills its storage."
                      >
                        <FormInput
                          name="form-max-responses"
                          type="number"
                          min="1"
                          step="1"
                          inputMode="numeric"
                          surface="primary"
                          placeholder="No limit"
                          value={settings.maxResponses ?? ""}
                          onChange={(e) => {
                            const raw = e.target.value;
                            if (raw === "") {
                              setSetting("maxResponses", null);
                              return;
                            }
                            const n = Number(raw);
                            // The field takes whole numbers of one or more.
                            // Ignore a half-typed decimal or a zero instead of
                            // clearing what the person already entered.
                            if (!Number.isFinite(n) || n < 1) return;
                            setSetting("maxResponses", Math.floor(n));
                          }}
                          disabled={!canWrite}
                          className="mb-0 w-36"
                        />
                      </SettingRow>
                    </SettingsGroup>
                    {usage ? (
                      <p className="px-2 text-xs tabular-nums text-primary">
                        Storage used · {formatStorage(usage.used_bytes)} of {formatStorage(usage.quota_bytes)}
                      </p>
                    ) : null}

                    <SettingsGroup title="People answering">
                      <SettingRow
                        title="Answers per browser"
                        description="Luna remembers each person in their browser. Someone can still answer again from another browser or device."
                      >
                        <SegmentedControl
                          options={[
                            { value: "one", label: "One", disabled: !canWrite },
                            { value: "unlimited", label: "Unlimited", disabled: !canWrite },
                          ]}
                          value={settings.responseLimit === "one" ? "one" : "unlimited"}
                          onChange={(v) => setSetting("responseLimit", v === "one" ? "one" : "unlimited")}
                          surface="primary"
                          aria-label="Answers per browser"
                        />
                      </SettingRow>
                      <Toggle
                        surface="primary"
                        label="Let people change their answers"
                        description="Each person gets their own edit link after sending."
                        checked={settings.allowEdits !== false}
                        disabled={!canWrite}
                        onChange={(next) => setSetting("allowEdits", next)}
                      />
                    </SettingsGroup>

                    <SettingsGroup title="After sending">
                      <div className="space-y-2">
                        <SettingRow
                          htmlFor="form-thank-you"
                          title="Thank-you message"
                          description={`People see this once they send. Leave it empty and Luna says “${DEFAULT_THANK_YOU}”`}
                        />
                        <AutoGrowTextarea
                          id="form-thank-you"
                          className="w-full resize-none rounded-large-element border-2 border-primary/30 surface-secondary px-5 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent"
                          value={settings.thankYou || ""}
                          onChange={(value) => setSetting("thankYou", value)}
                          placeholder={DEFAULT_THANK_YOU}
                          disabled={!canWrite}
                        />
                      </div>
                    </SettingsGroup>

                    <FormBehaviorSettings
                      settings={settings}
                      canWrite={canWrite}
                      onSetting={setSetting}
                    />

                    {keyStatus && (
                      <PaymentKeyCard
                        late
                        status={keyStatus}
                        canWrite={canWrite}
                        saving={keySaving}
                        error={keyError}
                        onSave={saveStripeKey}
                        onRemove={removeStripeKey}
                      />
                    )}
                  </Motion.section>
                </div>
              )}
          </SlidePages>
        )}
      </div>

      {dbEditor && source.saveFormSqlite && (
        <Suspense fallback={null}>
          <SqliteEditor
            name="answers.sqlite"
            sessionKey={`${driveId}:${path}`}
            canWrite={canWrite}
            initialBytes={dbEditor.bytes}
            revision={dbEditor.revision}
            onClose={() => setDbEditor(null)}
            onSave={async (bytes, revision) => {
              const next = await source.saveFormSqlite(driveId, path, bytes, revision);
              setDbEditor((current) =>
                current ? { ...current, revision: next.revision } : current,
              );
              queryClient.invalidateQueries({ queryKey: ["form-response-count", scope, path] });
              queryClient.invalidateQueries({ queryKey: ["form-usage", scope, path] });
              queryClient.invalidateQueries({ queryKey: responsesKey });
              queryClient.invalidateQueries({ queryKey: summaryKey });
              return next;
            }}
            onReload={
              source.formSqlite
                ? async () => {
                    const next = await source.formSqlite(driveId, path);
                    setDbEditor(next);
                    return next;
                  }
                : null
            }
            formMode
          />
        </Suspense>
      )}

      {!source.guest && (
        <ShareSheet
          open={Boolean(sharing)}
          startWithNewLink={sharing === "link"}
          subject={{ kind: "path", driveId, path }}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => setSharing(false)}
        />
      )}

      {pickingImageFor && (
        <PicturePicker
          driveId={driveId}
          formPath={path}
          startFolder={parentPath(path) ?? ""}
          onClose={() => setPickingImageFor(null)}
          onPicked={(pictureName) => {
            const id = pickingImageFor;
            setPickingImageFor(null);
            if (id) updateQuestion(id, { image: pictureName, imageAlt: "" });
            addToast({ type: "success", message: "Picture added" });
          }}
        />
      )}

      <ConfirmModal
        open={confirm != null}
        variant="warning"
        title={confirm?.title || "Are you sure?"}
        message={confirm?.message || ""}
        confirmLabel="Yes, do it"
        overlayClassName={NESTED_OVERLAY_CLASS}
        onClose={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
      />
    </div>
  );
}

BuilderSession.propTypes = {
  driveId: PropTypes.string.isRequired,
  path: PropTypes.string.isRequired,
  name: PropTypes.string.isRequired,
  canWrite: PropTypes.bool,
  onSaved: PropTypes.func,
  onRegisterSave: PropTypes.func.isRequired,
  onSaveStateChange: PropTypes.func.isRequired,
};

// Every textarea resizes itself to its text. Measuring one at a time (write
// height:auto, read scrollHeight) forces a full layout per textarea, so a form
// with a few hundred of them spent tens of seconds in layout when it opened.
// Resizes are queued and done in three passes — reset all, read all, write all —
// which costs two layouts however many textareas there are.
const growQueue = new Set();
let growScheduled = false;
function flushGrow() {
  growScheduled = false;
  const els = [...growQueue].filter((el) => el.isConnected);
  growQueue.clear();
  for (const el of els) el.style.height = "auto";
  const heights = els.map((el) => el.scrollHeight);
  els.forEach((el, i) => {
    el.style.height = `${heights[i]}px`;
  });
}
function queueGrow(el) {
  growQueue.add(el);
  if (!growScheduled) {
    growScheduled = true;
    queueMicrotask(flushGrow);
  }
}

/** A textarea that grows with what's typed, so nothing hides behind a scrollbar. */
function AutoGrowTextarea({ value, onChange, className, ...rest }) {
  const ref = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  useLayoutEffect(() => {
    if (ref.current) queueGrow(ref.current);
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      className={className}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      {...rest}
    />
  );
}

AutoGrowTextarea.propTypes = {
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
  className: PropTypes.string,
};

const fieldClass =
  "rounded-pill border-2 border-secondary/30 surface-primary px-4 py-1.5 text-sm outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

/** Cards mounted with the builder's first paint; the rest follow four per frame. */
const FIRST_CARDS = 4;

/** The control a person fills in — same shape as the answer page, not a grey stand-in. */
const previewFieldClass =
  "pointer-events-none w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none";

const answerPillClass =
  "flex items-center gap-3 rounded-pill border-2 border-secondary/30 surface-primary px-4 py-3 text-left text-base";

/**
 * A layer of related settings inside the settings card — the page-coloured
 * panel sits on the card so each group reads as its own surface.
 *
 * @param {{ title: string, children: import("react").ReactNode }} props
 */
function SettingsGroup({ title, children }) {
  return (
    <div className="rounded-large-element surface-primary p-4 space-y-4">
      <h4 className="font-mono text-sm font-normal text-secondary">{title}</h4>
      {children}
    </div>
  );
}

SettingsGroup.propTypes = {
  title: PropTypes.string.isRequired,
  children: PropTypes.node,
};

/**
 * One setting: the name and what it does on the left, its control on the
 * right — the same shape as a Toggle row, so every setting lines up. On a
 * narrow screen the control drops under the text.
 *
 * @param {{ title: string, description?: string, htmlFor?: string, children?: import("react").ReactNode }} props
 */
function SettingRow({ title, description, htmlFor, children }) {
  const Title = htmlFor ? "label" : "p";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1 basis-56">
        <Title htmlFor={htmlFor} className="block text-sm font-medium text-secondary">
          {title}
        </Title>
        {description ? <p className="mt-0.5 text-sm">{description}</p> : null}
      </div>
      {children}
    </div>
  );
}

SettingRow.propTypes = {
  title: PropTypes.string.isRequired,
  description: PropTypes.string,
  htmlFor: PropTypes.string,
  children: PropTypes.node,
};

/**
 * One question card. It is a plain animated element, not a Motion `Reorder`
 * item: each Reorder item mounted drag controls with a projection node, and
 * fifteen of those measured the scroll container for 74ms when the builder
 * opened. The drag is a window pointer gesture in the list itself (below), so
 * only the card under the finger moves and nothing is projected.
 */
function QuestionItem(props) {
  return (
    <Motion.div
      data-question-id={props.question.id}
      // Only opacity and scale: the drag writes `translate` on this element.
      initial={props.silent ? false : CARD_ENTER}
      animate={CARD_SHOWN}
      exit={CARD_EXIT}
      transition={SPRING}
      className={props.dragging ? "relative z-20 shadow-lg" : "relative"}
    >
      <QuestionCard {...props} />
    </Motion.div>
  );
}

/**
 * Memoized on what the card draws, like QuestionCard itself, and for the same
 * reason: adding a question re-renders the builder, and every other card's
 * animated wrapper used to re-render with it. Handlers are fresh each render
 * and close over the card's id from its own props, so they are not compared.
 * @param {Record<string, any>} prev @param {Record<string, any>} next
 */
function sameQuestionItem(prev, next) {
  return (
    prev.silent === next.silent &&
    prev.dragging === next.dragging &&
    sameQuestionCard(prev, next)
  );
}

const MemoQuestionItem = memo(QuestionItem, sameQuestionItem);

QuestionItem.propTypes = {
  silent: PropTypes.bool,
  question: PropTypes.object.isRequired,
  dragging: PropTypes.bool,
  onGripDown: PropTypes.func,
};

/**
 * One question in the builder — styled like the responder's card so what
 * you see is what people get.
 */
const QuestionCard = memo(function QuestionCard({
  question,
  index,
  isLast = false,
  number = 0,
  pageNumber = 0,
  canWrite,
  duplicatePayment = false,
  keySaved = false,
  autoFocus,
  onFocused,
  responses,
  answerSummary,
  hasAnswers,
  onGripDown = undefined,
  earlier = [],
  sections = EMPTY_LIST,
  variables = EMPTY_LIST,
  watchers = [],
  showQuestionIds = false,
  imageHref,
  onFocus,
  onBlur,
  onPickImage,
  onPatch,
  onChangeType,
  onRemove,
  onMove,
  onAddOption,
  onSetOptionLabel,
  onRemoveOption,
  onAddListItem,
  onSetListLabel,
  onRemoveListItem,
}) {
  const info = typeInfo(question.type);
  const labelRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const cardRef = useRef(/** @type {HTMLDivElement | null} */ (null));

  // A question that was just added takes focus and scrolls into view once
  // its enter animation has started.
  useEffect(() => {
    if (!autoFocus) return;
    const t = setTimeout(() => {
      labelRef.current?.focus({ preventScroll: true });
      cardRef.current?.scrollIntoView?.({ behavior: motionIsInstant() ? "auto" : "smooth", block: "center" });
      onFocused?.();
    }, 60);
    return () => clearTimeout(t);
  }, [autoFocus, onFocused]);

  // Option values people already picked — removing or renaming one of
  // those warns first; untouched ones just change. Summary totals cover the
  // whole answers file; the loaded page is the fallback before it arrives.
  const pickedCounts = useMemo(() => {
    const counts = new Map();
    if (!info.options) return counts;
    function add(value, count) {
      const picks = Array.isArray(value) ? value : value != null ? [value] : EMPTY_LIST;
      for (const pick of picks) {
        const key = String(pick);
        counts.set(key, (counts.get(key) || 0) + count);
      }
    }
    if (Array.isArray(answerSummary?.values) && answerSummary.values.length > 0) {
      for (const item of answerSummary.values) {
        add(item.value, Number(item.count) || 0);
      }
    } else {
      for (const response of responses) add(response?.answers?.[question.id], 1);
    }
    return counts;
  }, [info.options, answerSummary, responses, question.id]);

  function setBound(key, raw) {
    if (raw === "") {
      onPatch({ config: { [key]: null } });
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    onPatch({ config: { [key]: n } });
  }

  const kind = info.kind;
  const isInput = kind === "input";
  /** The id hint shows only while the form fills answers from the link, and never for a type the link ignores. */
  const idHintShown = showQuestionIds && isInput && !NEVER_PREFILL.has(question.type);
  const canRoute = (question.type === "choice" || question.type === "dropdown") && sections.length > 0;
  /** A picture on a question or a layout block, as the respondent sees it. */
  const renderPicture = () => (
    <img
      src={imageHref}
      loading="lazy"
      decoding="async"
      alt={question.imageAlt || ""}
      className="max-h-48 w-full rounded-large-element surface-primary object-contain"
    />
  );

  const showOther = question.config?.allowOther === true;
  const watching = watcherLine(watchers);
  const watcherColor = watchers[0]?.color || "var(--accent)";
  const labels = Array.isArray(question.config?.options) ? question.config.options : [];
  const ids = Array.isArray(question.config?.optionIds) ? question.config.optionIds : [];
  const options = labels.map((label, i) => ({ id: ids[i] || `i${i}`, label }));
  /** The rows or columns of a grid question, each with the id the editor renames and removes it by. */
  const listItems = (key, idKey) => {
    const list = Array.isArray(question.config?.[key]) ? question.config[key] : [];
    const listIds = Array.isArray(question.config?.[idKey]) ? question.config[idKey] : [];
    return list.map((label, i) => ({ id: listIds[i] || `${key}${i}`, label }));
  };
  const currentType = QUESTION_TYPES[question.type] ? question.type : "short_text";
  /** A grid's rows and columns, read once for its editor and its preview. */
  const gridRows = question.type === "matrix" ? listItems("rows", "rowIds") : EMPTY_LIST;
  const gridColumns = question.type === "matrix" ? listItems("columns", "columnIds") : EMPTY_LIST;
  const paymentFormulaError = (() => {
    if (question.type !== "payment" || question.config?.amountMode !== "formula") return undefined;
    const parsed = parseFormula(question.config.amountFormula);
    return parsed.ok === false ? parsed.error : undefined;
  })();
  const typeOptions =
    TEXT_OPTION_TYPES.has(question.type) ? (
      <TextOptions question={question} canWrite={canWrite} onPatch={onPatch} />
    ) : question.type === "rating" || question.type === "scale" || question.type === "slider" ? (
      <ScaleOptions question={question} canWrite={canWrite} onPatch={onPatch} />
    ) : question.type === "file" || question.type === "multi_file" ? (
      <FileOptions question={question} canWrite={canWrite} onPatch={onPatch} />
    ) : question.type === "payment" ? (
      <PaymentOptions
        question={question}
        canWrite={canWrite}
        onPatch={onPatch}
        keySaved={keySaved}
        isHttps={typeof window !== "undefined" && window.location.protocol === "https:"}
        formulaError={paymentFormulaError}
      />
    ) : question.type === "matrix" ? (
      <MatrixOptions
        rows={gridRows}
        columns={gridColumns}
        canWrite={canWrite}
        onAdd={onAddListItem}
        onRename={onSetListLabel}
        onRemove={onRemoveListItem}
      />
    ) : null;

  return (
    // contain:layout keeps a reorder from re-laying out every card's insides:
    // moving a card in the list then costs the container's block flow, not
    // three thousand boxes.
    <div
      ref={cardRef}
      className="rounded-large-element surface-secondary [contain:layout_paint] p-5 space-y-3"
      // Presence is question-shaped, like a selected spreadsheet cell: the
      // card that someone is working in gets their colour, with no cursor
      // tracking. Pointer-down counts too, because buttons and menus inside
      // the card never take DOM focus.
      style={watching ? { outline: `2px solid ${watcherColor}`, outlineOffset: "2px" } : undefined}
      onFocus={onFocus}
      onPointerDown={onFocus}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) onBlur?.();
      }}
    >
      <div className="flex items-center gap-2">
        {canWrite && (
          <button
            type="button"
            data-no-press-scale=""
            onPointerDown={(e) => {
              e.preventDefault();
              onGripDown?.(e);
            }}
            className="-ml-1 flex h-8 w-6 touch-none cursor-grab items-center justify-center rounded-pill active:cursor-grabbing m-state hover:text-primary focus-visible:ring-2 focus-visible:ring-accent no-focus-outline"
            aria-label={`Drag to reorder question ${index + 1}. You can also use the arrow buttons.`}
            title="Drag to reorder"
            tabIndex={-1}
          >
            <GripVertical size={ICON_SIZE.md} aria-hidden="true" />
          </button>
        )}
        {canWrite && (
          <>
            <Button
              variant="ghost"
              surface="secondary"
              size="iconSm"
              aria-label="Move this question up"
              tooltip="Move this question up"
              disabled={index === 0}
              onClick={() => onMove(index - 1)}
            >
              <ChevronUp size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              surface="secondary"
              size="iconSm"
              aria-label="Move this question down"
              tooltip="Move this question down"
              disabled={isLast}
              onClick={() => onMove(index + 1)}
            >
              <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </>
        )}
        {kind === "input" ? <QuestionNumber number={number} /> : null}
        {idHintShown ? (
          <InfoHint
            label={`Link id for question ${number}`}
            content={
              <>
                Add <InlinePill>?{question.id}=answer</InlinePill> to the link to fill this answer.
              </>
            }
          />
        ) : null}
        {Array.isArray(question.logic?.actions) && question.logic.actions.length > 0 ? (
          <Pill variant="muted">Has logic</Pill>
        ) : null}
        <div className="min-w-0 flex-1" />
        {watching ? (
          <span
            className="inline-flex max-w-48 items-center gap-1.5 rounded-chip border-2 border-primary/20 surface-primary px-2 py-0.5 text-xs"
            title={watching}
          >
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ backgroundColor: watcherColor }}
              aria-hidden="true"
            />
            <span className="truncate">{watching}</span>
          </span>
        ) : null}
        {canWrite ? (
          <Dropdown
            menu
            menuLabel="Question type"
            options={question.type === "payment" ? TYPE_MENU_OPTIONS_WITH_PAYMENT : TYPE_MENU_OPTIONS}
            value={currentType}
            onChange={(v) => onChangeType(v)}
            renderTrigger={({ open, toggle, onKeyDown }) => (
              <Button
                variant="outline"
                surface="secondary"
                size="sm"
                onClick={toggle}
                onKeyDown={onKeyDown}
                aria-label="Question type"
                aria-haspopup="menu"
                aria-expanded={open}
              >
                {info.label}
                <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
              </Button>
            )}
          />
        ) : (
          <span className="rounded-pill surface-primary px-3 py-1 font-mono text-xs font-normal">
            {info.label}
          </span>
        )}
        {canWrite && kind !== "section" && (
          <Button
            variant="ghost"
            surface="secondary"
            size="iconSm"
            aria-label="Remove this question"
            tooltip="Remove this question"
            onClick={onRemove}
          >
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
          </Button>
        )}
      </div>

      {kind === "section" ? (
        // The page card sits on its own surface so it reads as a block inside this card.
        <div className="rounded-large-element surface-primary p-2">
          <SectionCard
            section={question}
            pageNumber={pageNumber}
            sections={sections}
            canWrite={canWrite}
            onPatch={onPatch}
            onRemove={onRemove}
          />
        </div>
      ) : kind === "layout" ? (
        <>
          <LayoutBlockCard
            block={question}
            canWrite={canWrite}
            onPatch={onPatch}
            onPickImage={onPickImage}
            onRemove={undefined}
            renderImage={renderPicture}
          />
          {canWrite && (question.type === "text" || question.type === "heading") ? (
            <p className="flex items-center gap-1.5 text-xs">
              Can show calculated values
              <InfoHint
                label="Calculated values in text"
                content={
                  <>
                    Type <InlinePill>{"{{name}}"}</InlinePill> to show a calculated value.
                  </>
                }
              />
            </p>
          ) : null}
        </>
      ) : (
      <>
      <input
        ref={labelRef}
        className="w-full bg-transparent text-base text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        value={question.label || ""}
        onChange={(e) => onPatch({ label: e.target.value })}
        placeholder="Type the question"
        aria-label={`Question ${number}`}
        disabled={!canWrite}
      />

      {/* The hint edits in place, where people will read it. */}
      {canWrite || question.help ? (
        <input
          className="-mt-1 w-full bg-transparent text-sm text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          value={question.help || ""}
          onChange={(e) => onPatch({ help: e.target.value })}
          placeholder="Add a hint under the question (optional)"
          aria-label={`Hint for question ${number}`}
          disabled={!canWrite}
        />
      ) : null}

      <AnimatePresence initial={false}>
        {question.image ? (
          <Motion.img
            key={question.image}
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            src={imageHref}
            loading="lazy"
            decoding="async"
            alt={question.imageAlt || ""}
            className="max-h-48 w-full rounded-large-element surface-primary object-contain"
          />
        ) : null}
      </AnimatePresence>

      {/* The picture's description edits in place too; screen readers read
          it where the picture sits. */}
      {question.image && (canWrite || question.imageAlt) ? (
        <input
          className="-mt-1 w-full bg-transparent text-sm text-primary outline-none no-focus-outline"
          value={question.imageAlt || ""}
          onChange={(e) => onPatch({ imageAlt: e.target.value })}
          placeholder="Describe the picture for people who can't see it (optional)"
          aria-label={`Picture description for question ${number}`}
          disabled={!canWrite}
        />
      ) : null}

      <QuestionFace
        question={question}
        options={options}
        canWrite={canWrite}
        showOther={showOther}
        pickedCounts={pickedCounts}
        onAddOption={onAddOption}
        onSetOptionLabel={onSetOptionLabel}
        onRemoveOption={onRemoveOption}
        gridRows={gridRows}
        gridColumns={gridColumns}
      />
      {/* What this kind of question collects — a caption on the answer
          preview, above the divider, so it isn't read as describing the
          editing buttons below. */}
      {info.hint ? <p className="-mt-1 text-xs">{info.hint}</p> : null}
      {duplicatePayment ? (
        <PageNotice variant="warning">A form can only take one payment.</PageNotice>
      ) : null}
      {typeOptions && canWrite ? (
        // The panel is the page colour: the grid's row and column cards (drawn as cards) sit on it, and so do the field options.
        <div className="rounded-large-element surface-primary p-3">{typeOptions}</div>
      ) : null}
      {canWrite ? (
        <div className="rounded-large-element surface-primary p-3">
          <GeneralOptions question={question} canWrite={canWrite} onPatch={onPatch} />
        </div>
      ) : null}
      </>
      )}

      <div className="space-y-3 border-t border-primary/20 pt-3">
        {kind !== "section" && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm text-primary">Width</span>
            <WidthToggle width={question.width} disabled={!canWrite} onChange={(width) => onPatch({ width })} />
          </div>
        )}
        {canRoute && answerOptions(question).length > 0 && (
          <div className="rounded-large-element surface-primary p-2">
            <RoutesEditor
              options={answerOptions(question)}
              routes={question.config?.routes}
              sections={sections}
              canWrite={canWrite}
              onChange={(routes) => onPatch({ config: { routes } })}
            />
          </div>
        )}
        {canWrite && isInput && (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" surface="secondary" size="sm" onClick={onPickImage}>
              <ImagePlus size={ICON_SIZE.sm} aria-hidden="true" />
              {question.image ? "Change picture" : "Add a picture"}
            </Button>
            {question.image ? (
              <Button
                variant="ghost"
                surface="secondary"
                size="sm"
                onClick={() => onPatch({ image: "", imageAlt: "" })}
              >
                <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                Remove picture
              </Button>
            ) : null}
          </div>
        )}
        {info.options && !info.noOther && (
          <Toggle
            surface="secondary"
            label="Let people type their own answer"
            description="Adds an Other choice with a box to type in."
            checked={showOther}
            disabled={!canWrite}
            onChange={(next) => onPatch({ config: { allowOther: next } })}
          />
        )}
        {question.type === "number" && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-sm text-primary" htmlFor={`min-${question.id}`}>Minimum</label>
            <input
              id={`min-${question.id}`}
              type="number"
              className={cn(fieldClass, "w-32")}
              value={question.config?.min ?? ""}
              onChange={(e) => setBound("min", e.target.value)}
              disabled={!canWrite}
            />
            <label className="text-sm text-primary" htmlFor={`max-${question.id}`}>Maximum</label>
            <input
              id={`max-${question.id}`}
              type="number"
              className={cn(fieldClass, "w-32")}
              value={question.config?.max ?? ""}
              onChange={(e) => setBound("max", e.target.value)}
              disabled={!canWrite}
            />
          </div>
        )}
        <LogicEditor
          item={question}
          earlier={earlier}
          variables={variables}
          canWrite={canWrite}
          onChange={(logic) => onPatch({ logic })}
        />
        <div className="flex items-center justify-between gap-2">
          {hasAnswers && (
            <span className="text-xs">People have answered this</span>
          )}
          <div className="min-w-0 flex-1" />
          {isInput && !isGeneratedType(question.type) && (
            <Toggle
              surface="secondary"
              label="Required"
              checked={Boolean(question.required)}
              disabled={!canWrite}
              onChange={(next) => onPatch({ required: next })}
            />
          )}
        </div>
      </div>
    </div>
  );
}, sameQuestionCard);

/**
 * A card's handlers are made fresh on every parent render (they close over the
 * card's position), so comparing them would defeat the memo. Everything the
 * card draws is compared instead: during a drag the document does not change,
 * so only the cards whose number or place actually moved rebuild.
 *
 * @param {Record<string, any>} prev
 * @param {Record<string, any>} next
 */
function sameQuestionCard(prev, next) {
  return (
    prev.question === next.question &&
    prev.index === next.index &&
    prev.isLast === next.isLast &&
    prev.number === next.number &&
    prev.pageNumber === next.pageNumber &&
    prev.canWrite === next.canWrite &&
    prev.duplicatePayment === next.duplicatePayment &&
    prev.keySaved === next.keySaved &&
    prev.autoFocus === next.autoFocus &&
    prev.showQuestionIds === next.showQuestionIds &&
    prev.hasAnswers === next.hasAnswers &&
    prev.answerSummary === next.answerSummary &&
    prev.imageHref === next.imageHref &&
    sameItems(prev.responses, next.responses) &&
    sameItems(prev.earlier, next.earlier) &&
    sameItems(prev.sections, next.sections) &&
    sameItems(prev.variables, next.variables) &&
    sameItems(prev.watchers, next.watchers)
  );
}

/** Same array, item for item (the lists are rebuilt but their entries are not). */
function sameItems(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * "3 of 12" beside a question's buttons. The count comes from context, so a
 * question added at the end re-renders these chips, not twelve cards.
 * @param {{ number: number }} props
 */
function QuestionNumber({ number }) {
  const total = useContext(QuestionTotalContext);
  return (
    <span className="font-mono text-xs font-normal">
      {number} of {total}
    </span>
  );
}

/** @type {any} */ (QuestionNumber).propTypes = { number: PropTypes.number.isRequired };

/** @type {any} */ (QuestionCard).propTypes = {
  duplicatePayment: PropTypes.bool,
  keySaved: PropTypes.bool,
  question: PropTypes.object.isRequired,
  index: PropTypes.number.isRequired,
  isLast: PropTypes.bool,
  canWrite: PropTypes.bool,
  autoFocus: PropTypes.bool,
  onFocused: PropTypes.func,
  responses: PropTypes.array.isRequired,
  answerSummary: PropTypes.object,
  hasAnswers: PropTypes.bool,
  onGripDown: PropTypes.func,
  earlier: PropTypes.array,
  sections: PropTypes.array,
  variables: PropTypes.array,
  watchers: PropTypes.array,
  imageHref: PropTypes.string,
  onFocus: PropTypes.func,
  onBlur: PropTypes.func,
  onPickImage: PropTypes.func,
  onPatch: PropTypes.func.isRequired,
  onChangeType: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
  onMove: PropTypes.func.isRequired,
  onAddOption: PropTypes.func.isRequired,
  onSetOptionLabel: PropTypes.func.isRequired,
  onRemoveOption: PropTypes.func.isRequired,
  onAddListItem: PropTypes.func,
  onSetListLabel: PropTypes.func,
  onRemoveListItem: PropTypes.func,
};

/** @param {{ id: string, name: string }[]} watchers */
function watcherLine(watchers) {
  const names = (watchers || []).map((w) => w.name).filter(Boolean);
  if (names.length === 0) return "";
  if (names.length === 1) return `${names[0]} is on this question`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are on this question`;
  return `${names[0]} and ${names.length - 1} others are on this question`;
}

/**
 * The round mark in front of a choice — a dot for one pick, a tick box for many.
 * @param {{ multi?: boolean }} props
 */
function ChoiceMark({ multi = false }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-5 shrink-0 border-2 border-secondary/50",
        multi ? "rounded-md" : "rounded-full",
      )}
    />
  );
}

ChoiceMark.propTypes = { multi: PropTypes.bool };

/** A static, read-only look at the newer answer types, drawn like the control people will see. */
function typeSpecificPreview(question) {
  const field = (props) => <input readOnly tabIndex={-1} aria-hidden="true" className={previewFieldClass} {...props} />;
  switch (question.type) {
    case "phone":
      return field({ placeholder: question.config?.placeholder || "Phone number" });
    case "url":
      return field({ placeholder: question.config?.placeholder || "https://" });
    case "password":
      return field({ type: "password", placeholder: question.config?.placeholder || "Hidden as people type" });
    case "time":
      return field({ type: "time" });
    case "date_range":
      return (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {field({ type: "date", "aria-label": "Start date" })}
          {field({ type: "date", "aria-label": "End date" })}
        </div>
      );
    case "agree":
      return (
        <div className={answerPillClass} aria-hidden="true">
          <ChoiceMark multi />
          {question.label || "I agree"}
        </div>
      );
    case "toggle":
      return (
        <div aria-hidden="true" className="inline-flex items-center gap-3 self-start text-sm text-primary">
          <span className="inline-flex h-6 w-11 items-center rounded-pill border-2 border-primary surface-primary">
            <span className="ml-0.5 size-4 rounded-full border-2 border-primary" />
          </span>
          Off
        </div>
      );
    case "rating": {
      const { max } = scaleRange(question);
      return (
        <div className="flex gap-1" aria-hidden="true" data-preview="stars">
          {Array.from({ length: Math.min(20, Math.max(1, Math.round(max))) }, (_, i) => (
            <Star key={i} size={ICON_SIZE.md} />
          ))}
        </div>
      );
    }
    case "scale": {
      const { min, max } = scaleRange(question);
      const low = Math.round(min);
      const high = Math.min(low + 20, Math.max(low, Math.round(max)));
      return (
        <div className="flex flex-wrap gap-1.5" aria-hidden="true">
          {Array.from({ length: high - low + 1 }, (_, i) => (
            <span key={low + i} className="flex size-9 items-center justify-center rounded-pill border-2 border-secondary/30 surface-primary text-sm">
              {low + i}
            </span>
          ))}
        </div>
      );
    }
    case "slider":
      return <div aria-hidden="true" className="h-2 w-full rounded-pill surface-primary" />;
    case "multi_file":
      return (
        <div
          aria-hidden="true"
          data-preview="drop-zone"
          className="flex flex-col items-center justify-center gap-2 rounded-large-element border-2 border-dashed border-secondary/30 surface-primary p-6 text-center text-sm"
        >
          <Upload size={ICON_SIZE.md} aria-hidden="true" />
          Drop photos or PDFs here, or choose files.
        </div>
      );
    case "signature":
      // A blank pad with a signing line, nothing written in it.
      return (
        <div aria-hidden="true" className="flex h-28 flex-col justify-end rounded-large-element border-2 border-secondary/30 surface-primary px-6 pb-4">
          <div className="border-b-2 border-secondary/30" />
        </div>
      );
    case "barcode":
      return (
        <div aria-hidden="true" className="flex items-center gap-2">
          {field({ placeholder: "Scan or type the code" })}
          <Camera size={ICON_SIZE.md} className="shrink-0" />
        </div>
      );
    case "auto_id":
    case "uuid":
      return <p className="text-sm text-primary">Luna fills this in. Respondents never see it.</p>;
    default:
      return null;
  }
}

/** The grid people answer: one row of marks per row, under the column names. */
function MatrixPreview({ rows, columns }) {
  if (rows.length === 0 || columns.length === 0) return null;
  return (
    <div className="overflow-x-auto" data-preview="grid" aria-hidden="true">
      <table className="w-full border-separate border-spacing-0 text-sm">
        <thead>
          <tr>
            <td className="p-2" />
            {columns.map((column) => (
              <th key={column.id} scope="col" className="p-2 text-center font-normal text-primary">
                {column.label.trim() || "Column"}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-t border-secondary/15">
              <th scope="row" className="p-2 text-left font-normal text-primary">
                {row.label.trim() || "Row"}
              </th>
              {columns.map((column) => (
                <td key={column.id} className="p-2 text-center">
                  <span className="inline-flex justify-center">
                    <ChoiceMark />
                  </span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const gridItemShape = PropTypes.arrayOf(
  PropTypes.shape({ id: PropTypes.string, label: PropTypes.string }),
);

MatrixPreview.propTypes = {
  rows: gridItemShape.isRequired,
  columns: gridItemShape.isRequired,
};

/**
 * The face of a question — the same control the answer page shows.
 * Choice pills stay editable because those words are what people pick.
 * Dropdown options are edited as a list under the closed menu.
 */
function QuestionFace({
  question,
  options,
  canWrite,
  showOther,
  pickedCounts,
  onAddOption,
  onSetOptionLabel,
  onRemoveOption,
  gridRows = EMPTY_LIST,
  gridColumns = EMPTY_LIST,
}) {
  if (hasEditableOptions(question.type)) {
    const dropdown = question.type === "dropdown";
    const multi = question.type === "multi_choice";
    return (
      <div className="flex flex-col gap-2">
        {dropdown ? (
          <div
            aria-hidden="true"
            className="inline-flex w-full items-center justify-between rounded-pill surface-primary px-4 py-2 font-mono text-sm font-normal"
          >
            Pick one…
            <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />
          </div>
        ) : null}
        {dropdown ? <p className="text-xs">Options in the list</p> : null}
        <OptionList
          options={options}
          canWrite={canWrite}
          pickedCounts={pickedCounts}
          mark={dropdown ? null : <ChoiceMark multi={multi} />}
          numbered={question.type === "ranking"}
          compact={dropdown}
          onSetOptionLabel={onSetOptionLabel}
          onRemoveOption={onRemoveOption}
        />
        <AnimatePresence initial={false}>
          {showOther && !dropdown ? (
            <Motion.div
              key="other"
              initial={ROW_ENTER}
              animate={ROW_SHOWN}
              exit={ROW_EXIT}
              transition={SPRING}
              className="overflow-hidden"
            >
              <div className={answerPillClass} aria-hidden="true">
                <ChoiceMark multi={multi} />
                Other: people type their own
              </div>
            </Motion.div>
          ) : null}
        </AnimatePresence>
        {canWrite && (
          <div>
            <Button variant="outline" surface="secondary" size="sm" onClick={onAddOption}>
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              Add an option
            </Button>
          </div>
        )}
      </div>
    );
  }

  if (question.type === "yes_no") {
    return (
      <div className="flex flex-col gap-2" aria-hidden="true">
        {["Yes", "No"].map((option) => (
          <div key={option} className={answerPillClass}>
            <ChoiceMark />
            {option}
          </div>
        ))}
      </div>
    );
  }

  if (question.type === "long_text") {
    return (
      <textarea
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        rows={4}
        className={cn(previewFieldClass, "min-h-32 resize-none rounded-large-element")}
        placeholder={question.config?.placeholder || "Type your answer"}
      />
    );
  }

  if (question.type === "date") {
    return (
      <input
        type="date"
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        className={previewFieldClass}
      />
    );
  }

  if (question.type === "number") {
    return (
      <input
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        className={previewFieldClass}
        placeholder="0"
      />
    );
  }

  if (question.type === "email") {
    return (
      <input
        readOnly
        tabIndex={-1}
        aria-hidden="true"
        className={previewFieldClass}
        placeholder={question.config?.placeholder || "name@example.com"}
      />
    );
  }

  if (question.type === "file") {
    return (
      <div
        aria-hidden="true"
        className="inline-flex items-center gap-2 self-start rounded-pill border-2 border-primary px-4 py-2 text-sm text-primary"
      >
        <Upload size={ICON_SIZE.sm} aria-hidden="true" />
        Attach a photo or PDF
      </div>
    );
  }

  if (question.type === "matrix") {
    return <MatrixPreview rows={gridRows} columns={gridColumns} />;
  }
  const preview = typeSpecificPreview(question);
  if (preview) return preview;

  return (
    <input
      readOnly
      tabIndex={-1}
      aria-hidden="true"
      className={previewFieldClass}
      placeholder={question.config?.placeholder || "Type your answer"}
    />
  );
}

QuestionFace.propTypes = {
  question: PropTypes.object.isRequired,
  options: PropTypes.array.isRequired,
  canWrite: PropTypes.bool,
  showOther: PropTypes.bool,
  pickedCounts: PropTypes.instanceOf(Map).isRequired,
  onAddOption: PropTypes.func.isRequired,
  onSetOptionLabel: PropTypes.func.isRequired,
  onRemoveOption: PropTypes.func.isRequired,
  gridRows: gridItemShape,
  gridColumns: gridItemShape,
};

/**
 * Editable options, keyed by their stable ids so a new row slides in, a
 * removed one folds away, and focus stays on the row being typed in.
 */
function OptionList({ options, canWrite, pickedCounts, mark, numbered = false, compact, onSetOptionLabel, onRemoveOption }) {
  // Focus a row that appears after the first render (Add an option).
  const knownRef = useRef(new Set(options.map((o) => o.id)));
  const [focusId, setFocusId] = useState("");
  useEffect(() => {
    const fresh = options.find((o) => !knownRef.current.has(o.id));
    knownRef.current = new Set(options.map((o) => o.id));
    if (fresh) setFocusId(fresh.id);
  }, [options]);

  const counts = new Map();
  for (const o of options) {
    const key = o.label.trim();
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }

  return (
    <div className="flex flex-col">
      <AnimatePresence initial={false}>
        {options.map((option, optionIndex) => (
          <Motion.div
            key={option.id}
            initial={ROW_ENTER}
            animate={ROW_SHOWN}
            exit={ROW_EXIT}
            transition={SPRING}
            className="overflow-hidden"
          >
            <OptionRow
              option={option}
              index={optionIndex}
              canWrite={canWrite}
              mark={mark}
              numbered={numbered}
              compact={compact}
              autoFocus={focusId === option.id}
              duplicate={(counts.get(option.label.trim()) || 0) > 1}
              pickedCounts={pickedCounts}
              onChange={(label) => onSetOptionLabel(option.id, label)}
              onRemove={(originalLabel) =>
                onRemoveOption(option.id, option.label, pickedCounts.has(originalLabel))}
            />
          </Motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

OptionList.propTypes = {
  options: PropTypes.array.isRequired,
  canWrite: PropTypes.bool,
  pickedCounts: PropTypes.instanceOf(Map).isRequired,
  mark: PropTypes.node,
  numbered: PropTypes.bool,
  compact: PropTypes.bool,
  onSetOptionLabel: PropTypes.func.isRequired,
  onRemoveOption: PropTypes.func.isRequired,
};

function OptionRow({ option, index, canWrite, mark, numbered = false, compact, autoFocus, duplicate, pickedCounts, onChange, onRemove }) {
  const inputRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  // The wording answers were stored under when the builder opened. Answers
  // keep that wording, so renaming a picked option says what happens.
  const [original] = useState(option.label);
  const picked = pickedCounts.get(original) || 0;
  const renamed = picked > 0 && option.label !== original;

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  return (
    <div className="pb-2">
      <div className="flex items-center gap-2">
        <div className={cn(compact ? "" : answerPillClass, "min-w-0 flex-1", compact ? "" : "py-0 pr-2")}>
          {numbered ? (
            // A ranking shows its place in line, not a pick mark.
            <span
              data-preview="rank"
              aria-hidden="true"
              className="flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-secondary/50 text-xs tabular-nums text-secondary"
            >
              {index + 1}
            </span>
          ) : mark}
          <input
            ref={inputRef}
            className={cn(
              compact
                ? cn(fieldClass, "w-full")
                : "min-w-0 flex-1 bg-transparent py-3 text-base text-secondary outline-none no-focus-outline",
            )}
            value={option.label}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Type an option"
            aria-label={`Option ${index + 1}`}
            aria-invalid={duplicate || undefined}
            disabled={!canWrite}
          />
        </div>
        {canWrite && (
          <Button
            variant="ghost"
            surface="secondary"
            size="iconSm"
            aria-label={`Remove option ${index + 1}`}
            tooltip="Remove this option"
            onClick={() => onRemove(original)}
          >
            <Trash2 size={ICON_SIZE.xs} aria-hidden="true" />
          </Button>
        )}
      </div>
      {duplicate ? (
        <p className="mt-1 text-xs">
          Another option has the same text. Give each option its own text.
        </p>
      ) : !option.label.trim() && canWrite ? (
        <p className="mt-1 text-xs">Blank options are hidden from people answering.</p>
      ) : renamed ? (
        <p className="mt-1 text-xs">
          {picked === 1 ? "1 answer" : `${picked} answers`} picked “{original}”. Those stay under the old wording in the results.
        </p>
      ) : null}
    </div>
  );
}

OptionRow.propTypes = {
  option: PropTypes.shape({ id: PropTypes.string, label: PropTypes.string }).isRequired,
  index: PropTypes.number.isRequired,
  canWrite: PropTypes.bool,
  mark: PropTypes.node,
  compact: PropTypes.bool,
  autoFocus: PropTypes.bool,
  duplicate: PropTypes.bool,
  pickedCounts: PropTypes.instanceOf(Map).isRequired,
  onChange: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
};

/**
 * Pick a picture already on Luna, or upload one from this device. Either
 * way Luna copies it next to the form, so the answer link can show it
 * without opening anything else on the drive.
 */
function PicturePicker({ driveId, formPath, startFolder, onPicked, onClose }) {
  const source = useFileSource();
  const [folder, setFolder] = useState(startFolder);
  const [picked, setPicked] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const uploadRef = useRef(/** @type {HTMLInputElement | null} */ (null));

  async function run(task) {
    setSaving(true);
    setSaveError("");
    try {
      const pictureName = await task();
      if (!pictureName) throw new Error("Luna didn't keep that picture. Try again.");
      onPicked(pictureName);
    } catch (err) {
      setSaveError(apiErrorMessage(err, "Luna couldn't add that picture. Try another one."));
    } finally {
      setSaving(false);
    }
  }

  function usePicked() {
    if (!isImageFileName(picked.split("/").pop() ?? "")) {
      setSaveError("Pick a JPG, PNG, GIF, or WebP picture.");
      return;
    }
    run(() => source.copyFormPicture(driveId, formPath, picked));
  }

  return (
    <ModalCard
      open
      title="Choose a picture"
      onClose={onClose}
      overlayClassName={NESTED_OVERLAY_CLASS}
    >
      <div className="space-y-3">
        <p className="text-sm text-primary">
          Choose a picture already on Luna, or upload a JPG, PNG, GIF, or WebP (up to 20 MB).
          Luna keeps a copy next to the form so people answering can see it.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            disabled={saving}
            onClick={() => uploadRef.current?.click()}
          >
            <Upload size={ICON_SIZE.sm} aria-hidden="true" />
            Upload from this device
          </Button>
          <input
            ref={uploadRef}
            type="file"
            accept="image/jpeg,image/png,image/gif,image/webp,.jpg,.jpeg,.png,.gif,.webp"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) run(() => source.uploadFormPicture(driveId, formPath, file));
            }}
          />
        </div>
        <ModalErrorNotice error={saveError} />
        {saving ? (
          <div className="flex items-center gap-2" role="status">
            <Spinner size="sm" decorative />
            <span className="text-sm text-primary">Adding the picture</span>
          </div>
        ) : (
          <FileBrowser
            driveId={driveId}
            path={folder}
            onPathChange={(nextPath) => {
              setFolder(nextPath);
              setPicked("");
            }}
            pickerMode="file"
            selectedPath={picked || null}
            onSelect={(ctx) => setPicked(ctx.fullPath)}
            multiSelect={false}
            enableDownload={false}
            enableUploadDrop={false}
            dense
            surface="primary"
          />
        )}
        <div className="flex flex-wrap gap-3">
          <Button
            variant="primary"
            surface="secondary"
            disabled={!picked || saving}
            onClick={usePicked}
          >
            <Check size={ICON_SIZE.sm} aria-hidden="true" />
            Use this picture
          </Button>
          <Button variant="outline" surface="secondary" disabled={saving} onClick={onClose}>
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Cancel
          </Button>
        </div>
      </div>
    </ModalCard>
  );
}

PicturePicker.propTypes = {
  driveId: PropTypes.string.isRequired,
  formPath: PropTypes.string.isRequired,
  startFolder: PropTypes.string.isRequired,
  onPicked: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};

/** A short storage figure for the form's quota line. */
function formatStorage(bytes) {
  const n = Number(bytes) || 0;
  if (n === 0) return "0 KB";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  const mb = n / (1024 * 1024);
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** "+ Add a question" — the shared dropdown menu with an accent trigger. */
function AddQuestionButton({ onAdd }) {
  // Menu mode draws the group headings: Questions, then Layout (sections live there).
  return (
    <Dropdown
      menu
      menuLabel="Add a question"
      options={TYPE_MENU_OPTIONS}
      value=""
      onChange={(type) => onAdd(type)}
      aria-label="Add a question"
      renderTrigger={({ open, toggle, onKeyDown }) => (
        <Button
          variant="secondary"
          surface="primary"
          haptic={false}
          onClick={toggle}
          onKeyDown={onKeyDown}
          aria-expanded={open}
          aria-haspopup="menu"
        >
          <Plus
            size={ICON_SIZE.sm}
            aria-hidden="true"
            className={cn("m-indicator ", open && "rotate-45")}
          />
          Add a question
        </Button>
      )}
    />
  );
}

AddQuestionButton.propTypes = {
  onAdd: PropTypes.func.isRequired,
};
