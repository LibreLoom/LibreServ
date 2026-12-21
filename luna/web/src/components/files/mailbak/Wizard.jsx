// The six-step setup wizard: address, sign-in, test, folders, schedule, start.
// One flat draft lives here; every step gets the whole draft and merges its
// patch at the top level, so each answer is in one place when Start runs.
import { useCallback, useState } from "react";
import PropTypes from "prop-types";
import { useQueryClient } from "@tanstack/react-query";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import StepTransition from "@libreloom/ui/components/common/StepTransition.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { apiErrorMessage } from "../../../lib/api.js";
import { saveSetupProgress, setupFinish } from "./api.js";
import { invalidateAll, setupProgressKey } from "./queries.js";
import InsetRow from "./InsetRow.jsx";
import AccountStep from "./steps/AccountStep.jsx";
import FoldersStep from "./steps/FoldersStep.jsx";
import ScheduleStep from "./steps/ScheduleStep.jsx";
import SearchStep from "./steps/SearchStep.jsx";
import SignInStep from "./steps/SignInStep.jsx";
import TestStep from "./steps/TestStep.jsx";
import { ArrowLeft, ArrowRight, Check } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const STEPS = ["account", "signin", "test", "folders", "schedule", "start"];

/** The steps only ever run inside the wizard; the const type keeps that literal. */
const WIZARD_MODE = /** @type {"wizard"} */ ("wizard");
/** The Search and Photos dialog reuses the Settings card's controls. */
const SETTINGS_MODE = /** @type {"settings"} */ ("settings");

const STEP_NAMES = {
  account: "Email address",
  signin: "Sign in",
  test: "Test",
  folders: "Folders",
  schedule: "Schedule",
  start: "Start",
};

const SCHEDULE_LABELS = {
  "15m": "Every 15 minutes",
  "1h": "Every hour",
  "6h": "Every 6 hours",
  "1d": "Every day",
};

const INITIAL = {
  address: "",
  check: null,
  provider: "",
  signin: "",
  password: "",
  host: "",
  port: undefined,
  security: "tls",
  username: "",
  folders: [],
  schedule: "1h",
  index_search: true,
  index_ocr: true,
  index_photos: true,
  test: null,
  trust_fingerprint: undefined,
};

/**
 * The step and draft saved in the backup file. A password never comes back
 * from the file, so a resumed later step relies on Luna's saved credential
 * and the sign-in step asks for the password again when edited.
 * @param {{ current_step?: string, step_data?: Record<string, any> } | null} [progress]
 */
function progressState(progress) {
  const index = STEPS.indexOf(progress?.current_step);
  const data =
    progress?.step_data && typeof progress.step_data === "object"
      ? progress.step_data
      : {};
  const { password: _password, ...saved } = data;
  return {
    index: index >= 0 ? index : 0,
    draft: { ...INITIAL, ...saved },
  };
}

/** The one-line heading above each step. */
function headingFor(step, signin, testFailed) {
  if (step === "account") return "Which email account?";
  if (step === "signin") {
    if (signin === "microsoft") return "Sign in with Microsoft";
    if (signin === "password") return "Enter your mail server";
    return "Add an app password";
  }
  if (step === "test") return testFailed ? "The test didn't pass" : "Testing the connection";
  if (step === "folders") return "Which folders?";
  if (step === "schedule") return "How often should Luna check?";
  return "Ready to start";
}

/**
 * The body /setup/finish takes. The client-only `check` and `test` answers
 * stay here, and empty optional fields are left out so the server never reads
 * an empty host or password.
 * @param {Record<string, any>} draft
 */
function finishBody(draft) {
  const body = { ...draft };
  delete body.check;
  delete body.test;
  for (const key of ["password", "host", "port", "security", "username", "trust_fingerprint"]) {
    if (body[key] === "" || body[key] == null) delete body[key];
  }
  // The field is text, the server takes a number.
  if (body.port != null) body.port = Number(body.port);
  return body;
}

/**
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite: boolean,
 *   initialProgress?: { current_step?: string, step_data?: Record<string, any> } | null,
 *   onDone?: () => void,
 * }} props
 */
export default function Wizard({ file, canWrite, initialProgress, onDone }) {
  const queryClient = useQueryClient();
  const [stepIndex, setStepIndex] = useState(
    () => progressState(initialProgress).index,
  );
  const [draft, setDraft] = useState(
    () => progressState(initialProgress).draft,
  );
  const [validByStep, setValidByStep] = useState({});
  const [testFailed, setTestFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const step = STEPS[stepIndex];

  const patch = useCallback((slice) => {
    setDraft((current) => {
      const next = { ...current, ...slice };
      const serverChanged =
        ("address" in slice && slice.address !== current.address) ||
        ("provider" in slice && slice.provider !== current.provider) ||
        ("signin" in slice && slice.signin !== current.signin);
      if (serverChanged) next.password = "";
      return next;
    });
  }, []);

  // Each step reports whether Continue may go on. The test step's answer also
  // chooses its heading, so a failed test says so above its rows.
  const onValid = useCallback(
    (ok) => {
      setValidByStep((current) => (current[step] === ok ? current : { ...current, [step]: ok }));
      if (step === "test") setTestFailed(!ok);
    },
    [step],
  );

  /** Move to a step and forget that step's earlier answer, so it reports again. */
  const moveTo = (index) => {
    const target = STEPS[index];
    setError(null);
    setTestFailed(false);
    setSettingsOpen(false);
    setValidByStep((current) => {
      if (!(target in current)) return current;
      const next = { ...current };
      delete next[target];
      return next;
    });
    setStepIndex(index);
  };

  /** Save the step being moved to, with its non-secret draft. */
  const saveProgress = async (nextStep) => {
    const { password, ...stepData } = draft;
    const body = { current_step: nextStep, step_data: stepData };
    if (password && draft.signin !== "microsoft") body.password = password;
    try {
      const saved = await saveSetupProgress(file, body);
      if (saved && typeof saved === "object" && typeof saved.current_step === "string") {
        queryClient.setQueryData(setupProgressKey(file), saved);
      }
      return true;
    } catch (err) {
      setError(apiErrorMessage(err, "Could not save setup progress."));
      return false;
    }
  };

  const goBack = async () => {
    if (saving) return;
    // The test is the one step whose Back asks for a fresh sign-in rather than
    // a retry of itself.
    const targetIndex =
      step === "test" ? STEPS.indexOf("signin") : stepIndex - 1;
    if (targetIndex < 0) return;
    setSaving(true);
    setError(null);
    const saved = await saveProgress(STEPS[targetIndex]);
    setSaving(false);
    if (saved) moveTo(targetIndex);
  };

  const finish = async () => {
    setSaving(true);
    setError(null);
    try {
      await setupFinish(file, finishBody(draft));
      await invalidateAll(queryClient, file);
      onDone?.();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not start the backup."));
    } finally {
      setSaving(false);
    }
  };

  const goNext = async () => {
    if (saving) return;
    if (step === "start") {
      await finish();
      return;
    }
    const targetIndex = stepIndex + 1;
    setSaving(true);
    setError(null);
    const saved = await saveProgress(STEPS[targetIndex]);
    setSaving(false);
    if (saved) moveTo(targetIndex);
  };

  const ctx = {
    file,
    canWrite,
    mode: WIZARD_MODE,
    onValid,
    check: draft.check,
    folders: draft.test?.folders,
    onTest: (answer) => patch({ test: answer }),
  };

  let body;
  if (step === "account") {
    body = <AccountStep value={draft} onChange={patch} ctx={ctx} />;
  } else if (step === "signin") {
    body = <SignInStep value={draft} onChange={patch} ctx={ctx} />;
  } else if (step === "test") {
    body = <TestStep value={draft} onChange={patch} ctx={ctx} />;
  } else if (step === "folders") {
    body = <FoldersStep value={draft} onChange={patch} ctx={ctx} />;
  } else if (step === "schedule") {
    body = <ScheduleStep value={draft} onChange={patch} ctx={ctx} />;
  } else {
    body = (
      <div className="space-y-3">
        <Card surface="primary" padding={false}>
          <InsetRow label="Account">
            {draft.address ? <InlinePill>{draft.address}</InlinePill> : "Not set"}
          </InsetRow>
          <InsetRow label="Sign-in">{signInLabel(draft.signin)}</InsetRow>
          <InsetRow label="Folders">
            {draft.folders.length > 0 ? (
              <span className="flex max-w-[240px] flex-wrap justify-end gap-1">
                {draft.folders.map((name) => (
                  <InlinePill key={name}>{name}</InlinePill>
                ))}
              </span>
            ) : (
              "None"
            )}
          </InsetRow>
          <InsetRow label="Check">{SCHEDULE_LABELS[draft.schedule] || "Every hour"}</InsetRow>
          <InsetRow label="In search and Photos" hideDivider>
            {searchOn(draft) ? "On" : "Off"}
          </InsetRow>
        </Card>
        <p className="text-sm">
          {searchNote(draft)} Change this in{" "}
          <button
            type="button"
            className="text-primary underline decoration-accent underline-offset-2 hover:decoration-current cursor-pointer rounded-sm m-state"
            onClick={() => {
              haptic("light");
              setSettingsOpen(true);
            }}
          >
            Settings
          </button>
          .
        </p>
      </div>
    );
  }

  // Setup writes the sign-in, so a Read-only person gets the sentence that
  // says who can do it instead of a wizard whose first step cannot be saved.
  if (!canWrite) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Card className="w-full max-w-[560px]" late>
          <div className="space-y-4">
            <h3 className="font-mono text-base">Set up this email backup</h3>
            <p className="text-sm">Ask someone with Write access to set this backup up.</p>
          </div>
        </Card>
      </div>
    );
  }

  const canContinue = step === "start" ? true : validByStep[step] === true;

  // The editor opens on its loading screen, so the setup card is late content:
  // it fades in when the answer replaces the loader instead of snapping on.
  return (
    <div className="flex flex-1 items-center justify-center p-4">
      <Card className="w-full max-w-[560px]" late noHeightAnim={false}>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <span className="flex-1 font-mono text-sm">
              Step {stepIndex + 1} of 6: {STEP_NAMES[step]}
            </span>
            <div className="flex items-center gap-1" aria-hidden="true">
              {STEPS.map((entry, index) => (
                <span
                  key={entry}
                  className={cn(
                    "h-2 rounded-pill border border-primary/30",
                    index === stepIndex ? "w-6 border-primary" : "w-2",
                    index < stepIndex && "surface-primary border-transparent",
                  )}
                />
              ))}
            </div>
          </div>

          <StepTransition step={step} order={STEPS} className="space-y-3">
            <h3 className="font-mono text-base">{headingFor(step, draft.signin, testFailed)}</h3>
            {body}
          </StepTransition>

          {error && <InlineError surface="secondary">{error}</InlineError>}

          <div className="flex flex-wrap justify-end gap-2">
            {stepIndex > 0 && (
              <Button variant="outline" onClick={goBack} disabled={saving}>
                <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />
                Back
              </Button>
            )}
            <Button onClick={goNext} loading={saving} disabled={!canContinue}>
              {step === "start" ? "Start backup" : "Continue"}
              <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </div>
        </div>
      </Card>
      <ModalCard
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        title="Search and Photos"
        overlayClassName={NESTED_OVERLAY_CLASS}
        footer={
          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setSettingsOpen(false)}>
              <Check size={ICON_SIZE.sm} aria-hidden="true" />
              Done
            </Button>
          </div>
        }
      >
        <SearchStep
          value={draft}
          onChange={patch}
          ctx={{ file, canWrite, mode: SETTINGS_MODE }}
        />
      </ModalCard>
    </div>
  );
}

/**
 * The words for the sign-in method in the summary.
 * @param {string} [signin]
 */
function signInLabel(signin) {
  if (signin === "microsoft") return "Microsoft sign-in";
  if (signin === "password") return "Password";
  return "App password";
}

/** True when any of the search and Photos switches is on. */
function searchOn(draft) {
  return Boolean(draft.index_search || draft.index_ocr || draft.index_photos);
}

/** The sentence before the Settings link, true for the switches as set. */
function searchNote(draft) {
  const switches = [draft.index_search, draft.index_ocr, draft.index_photos];
  const on = switches.filter((value) => value !== false).length;
  if (on === switches.length) return "Mail will show up in search and Photos.";
  if (on === 0) return "Mail won't show up in search or Photos.";
  return "Only what you kept on will show up in search and Photos.";
}

Wizard.propTypes = {
  file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
  canWrite: PropTypes.bool,
  initialProgress: PropTypes.shape({
    current_step: PropTypes.string,
    step_data: PropTypes.object,
  }),
  onDone: PropTypes.func,
};
