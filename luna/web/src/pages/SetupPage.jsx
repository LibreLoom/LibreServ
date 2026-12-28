import { cn } from "@libreloom/ui/lib/utils.js";
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowRight, Check, ChevronLeft, Eye, EyeOff, Lock, RefreshCw, X } from "lucide-react";
import PropTypes from "prop-types";
import { LunaMark } from "@libreloom/ui/components/common/ProductMark.jsx";
import { STARTUP_TIMEOUT_MS, apiErrorMessage, getJson, postJson, ApiError } from "../lib/api";
import { formatDeviceTokenInput, isValidDeviceToken, normalizeDeviceToken } from "../lib/deviceIdentity.js";
import {
  PASSWORD_POLICY_HINT,
  PASSWORD_FIELD_PLACEHOLDER,
  passwordChecks,
} from "@libreloom/ui/lib/passwordPolicy.js";
import {
  USERNAME_POLICY_HINT,
  displayNamePolicyError,
  isValidDisplayName,
  isValidUsername,
  usernamePolicyError,
} from "../lib/usernamePolicy";
import {
  hasSetupTokenInHash,
  readSetupTokenFromHash,
  stripSetupTokenFromHash,
} from "../lib/setupTokenParam.js";
import { useAuth } from "../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import useSetupProgress from "../hooks/useSetupProgress";
import StepTransition from "@libreloom/ui/components/common/StepTransition.jsx";
import StepDots from "@libreloom/ui/components/common/StepDots.jsx";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { useMotionInstant } from "@libreloom/ui/hooks/useMotionPreference.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import DotMatrixLoader from "@libreloom/ui/components/ui/DotMatrixLoader.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import PreflightStep from "../components/setup/PreflightStep.jsx";
import DiscoveryPaths from "../components/setup/DiscoveryPaths.jsx";
import TextLink from "../components/ui/TextLink";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import usePasswordBreachCheck, { BREACHED_PASSWORD_MESSAGE } from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck.js";
import usePageTitle from "../hooks/usePageTitle.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

// ─── Step constants ───────────────────────────────────────────────────────────
const STEP = {
  WELCOME:    "welcome",
  PREFLIGHT:  "preflight",
  ACCOUNT:    "account",
  NAME:       "name",
  DONE:       "done",
};

// Shared input style for the inverted (bg-secondary) setup card: a transparent
// field with a primary-toned border; text is primary (inverted to match the card).
// Same constant as Sol's SetupPage so the two wizards read identically.
const WIZARD_INPUT_CLASS =
  "w-full px-5 py-3.5 rounded-pill border border-primary/20 bg-transparent text-primary font-mono text-sm focus:outline-none focus:border-primary/50 m-state";

// ─── Full-screen shell (bg-primary = page background) ────────────────────────
function SetupShell({ children }) {
  return (
    <div data-slot="setup-page" className="min-h-screen flex flex-col items-center justify-center surface-primary px-4 py-12">
      {children}
    </div>
  );
}
SetupShell.propTypes = { children: PropTypes.node.isRequired };

// The step content slides on the M3 shared axis X (--m3-duration-page). The
// first step is still; SetupCard passes animate={false} until the step key
// changes, and the shared StepTransition drops the class once it ends.
const SLIDE_MS = M3_TIME.page;

// ─── Card surface (standard secondary card) ─────────────────────────────────
// All step content lives on the shared Card (surface secondary: inverted, high
// contrast, text-primary). Its measured height glides when a step changes size,
// so the card resizes smoothly instead of snapping as content comes and goes.
//
// The card itself does NOT fly in on mount — it stays in place. Step-to-step
// transitions slide the INNER content in from the right (advancing) or left
// (going back), keyed so it remounts and the slide replays within the card
// bounds (overflow-hidden clips the offset). Direction and key arrive as props
// from SetupPage.
//
// While `loading`, the card holds its (invisible) content so it is already the
// size of the first step, and a dot-matrix wave fills it. When loading ends the
// wave fades out over the content.
const LOADER_FADE_MS = M3_TIME.feedback;

/**
 * @param {{
 *   children: import("react").ReactNode,
 *   className?: string,
 *   header?: import("react").ReactNode,
 *   loading?: boolean,
 *   stepKey: string,
 *   direction?: "left" | "right",
 * }} props
 */
function SetupCard({ children, className = "", header = null, loading = false, stepKey, direction = "right" }) {
  const firstKey = useRef(stepKey);
  const animateStep = stepKey !== firstKey.current;
  const [loaderGone, setLoaderGone] = useState(false);
  const reducedMotion = useMotionInstant();

  // Keep the loader mounted until its fade-out has finished.
  useEffect(() => {
    if (loading || reducedMotion) return undefined;
    const id = window.setTimeout(() => setLoaderGone(true), LOADER_FADE_MS);
    return () => window.clearTimeout(id);
  }, [loading, reducedMotion]);

  return (
    <Card
      surface="secondary"
      padding={false}
      noHeightAnim={false}
      className="relative w-full max-w-md overflow-hidden"
    >
      <div
        className={cn("p-8", loading && "invisible")}
        aria-hidden={loading || undefined}
        inert={loading || undefined}
      >
        {header}
        <StepTransition
          key={stepKey}
          step={stepKey}
          className={className}
          direction={direction}
          animate={animateStep}
          oneShot
        >
          {children}
        </StepTransition>
      </div>
      {(loading || (!reducedMotion && !loaderGone)) && (
        <div
          className={cn(
            "m-fade absolute inset-0 z-10 surface-secondary",
            loading ? "opacity-100" : "opacity-0 pointer-events-none",
          )}
        >
          {/* Inset so the wave stays on the card and clear of its rounded edge. */}
          <div className="absolute inset-6">
            <DotMatrixLoader bare label="Loading setup" decorative={!loading} />
          </div>
        </div>
      )}
    </Card>
  );
}
SetupCard.propTypes = {
  children:  PropTypes.node.isRequired,
  className: PropTypes.string,
  header:    PropTypes.node,
  loading:   PropTypes.bool,
  stepKey:   PropTypes.string.isRequired,
  direction: PropTypes.oneOf(["left", "right"]),
};

// ─── Step progress dots (on the card, so use primary colors) ─────────────────
// The shared indicator across both products: a plain row of dots — active is
// a wider pill (smoothly stretched, no entrance cascade,
// no breathe) — plus Sol's "N / M" step counter on the right.
// Shown on every step, including Welcome. Rendered by the shared StepDots.
const VISIBLE_STEPS = [
  { id: STEP.WELCOME,    label: "Welcome" },
  { id: STEP.PREFLIGHT,  label: "System check" },
  { id: STEP.ACCOUNT,    label: "Account" },
  { id: STEP.NAME,       label: "Name" },
  { id: STEP.DONE,       label: "Done" },
];

// ─── Logo mark ────────────────────────────────────────────────────────────────
// Takes the card's text color, so it inverts with the setup card in both themes.
function LogoMark({ size = 64 }) {
  return <LunaMark size={size} />;
}
LogoMark.propTypes = { size: PropTypes.number };

// ─── STEP: Welcome ────────────────────────────────────────────────────────────
// Content-only: SetupPage renders the persistent shell (SetupShell + SetupCard
// with the dots header) around the current step, so the card and the dot row
// survive step changes and the active dot's width smoothly transitions.
//
function WelcomeStep({ onBegin, advancing = false }) {
  return (
    <div className="flex flex-col items-center text-center">
      <div className="mb-10">
        <LogoMark size={120} />
      </div>

      <h1 className="font-mono text-5xl font-normal text-primary mb-4">
        Welcome.
      </h1>

      <p className="text-primary text-xl leading-[1.65] mb-12 max-w-[22rem]">
        Let&rsquo;s get Luna set up for you.
      </p>

      <div>
        <Button
          variant="primary"
          onClick={onBegin}
          loading={advancing}
          className="group px-9 py-4 font-mono"
        >
          Begin setup
          <ArrowRight className="w-4 h-4" />
        </Button>
      </div>
    </div>
  );
}
WelcomeStep.propTypes = {
  onBegin: PropTypes.func.isRequired,
  advancing: PropTypes.bool,
};



// ─── Password strength (same policy as Sol + lunad) ─────────────────────
// Acceptable = 12+ chars, a letter, and a digit. Symbols strengthen the bar but
// are NOT required — gating on them would reject passwords the backend accepts.
function strengthInfo(pw) {
  if (!pw) return null;
  return passwordChecks(pw);
}

/** @param {{ id: any, label: any, hint?: any, children: any, error?: any, shake?: any, loading?: boolean }} _ */
function FormField({ id, label, hint, children, error, shake, loading = false }) {
  return (
    <div>
      <FieldLabel
        htmlFor={id}
        surface="secondary"
        error={error}
        shake={shake}
        loading={loading}
      >
        {label}
      </FieldLabel>
      {children}
      {hint && <p className="text-xs text-primary mt-1.5 pl-5">{hint}</p>}
    </div>
  );
}
FormField.propTypes = {
  id:       PropTypes.string.isRequired,
  label:    PropTypes.string.isRequired,
  hint:     PropTypes.string,
  children: PropTypes.node.isRequired,
  error:    PropTypes.any,
  shake:    PropTypes.any,
  loading:  PropTypes.bool,
};

// ─── Setup errors ─────────────────────────────────────────────────────────────
// A setup failure names the action that failed and what to do next instead of
// showing Luna's status-only sentence with no context. When Luna answered with
// a status but no message of her own, the code sits behind an InfoHint so the
// card stays plain and the detail is there if the person needs to report it.

/**
 * @param {unknown} err
 * @param {string} fallback Names the failed action and the next step.
 * @param {string} action Lowercase phrase describing what was being done.
 */
function setupError(err, fallback, action) {
  if (typeof err === "string") return { message: err };
  return { message: apiErrorMessage(err, fallback), raw: err, action };
}

/** @param {{ error?: any, className?: string }} _ */
function SetupError({ error, className = "" }) {
  if (!error) return null;
  const { message, raw, action } = typeof error === "string" ? { message: error } : error;
  const detail = raw instanceof ApiError && raw.generic && raw.status
    ? <>
        Luna answered with status <InlinePill>{raw.status}</InlinePill>
        {raw.code ? <> and code <InlinePill>{raw.code}</InlinePill></> : null} while {action}.
        {" "}Try again in a moment, or restart Luna if it keeps failing.
      </>
    : null;
  return (
    <InlineError className={className}>
      {message}
      {detail ? <InfoHint content={detail} label="More about this error" className="ml-1" /> : null}
    </InlineError>
  );
}
SetupError.propTypes = { error: PropTypes.any, className: PropTypes.string };

// ─── STEP: Account ────────────────────────────────────────────────────────────
// Focus is sent immediately to the visible text entry box on mount and
// on every substep transition.

function AccountStep({ hasAdmin, onContinue, deviceToken, offLan, deviceTokenSet = null, onRetryDeviceToken }) {
  const { user, register, login } = useAuth();
  const { addToast } = useToast();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    display_name:     "",
    username:         "",
    password:         "",
    confirm_password: "",
    device_token:    formatDeviceTokenInput(deviceToken),
  });
  const [showPw, setShowPw]         = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [fieldError, setFieldError] = useState(null);
  const [formError, setFormError] = useState(null);
  const [authSubStep, setAuthSubStep] = useState(0);
  const [authSubDir, setAuthSubDir]   = useState(/** @type {"left" | "right"} */ ("right"));
  // Luna says when this page is reached from outside the home network; only
  // then is the device token asked for. A token from the setup link fills it
  // in and skips the substep, and the substep comes back if Luna refuses it.
  const [tokenRefused, setTokenRefused] = useState(false);
  // Only animate field swaps after the user moves between substeps — not on
  // the initial mount (parent SetupCard already owns that entrance).
  const authSubAnimatedRef = useRef(false);
  // When this step arrived: a sub-step swap inside the step's own entrance
  // slide (SLIDE_MS) does not add a second shared-axis slide on the card.
  // Set in a layout effect (mount time is not known during render), before any
  // event can read it.
  const stepMountedAtRef = useRef(0);
  useLayoutEffect(() => {
    stepMountedAtRef.current = performance.now();
  }, []);
  const fieldInputRef = useRef(null);
  // The breach check runs when the password is first entered, not after the
  // confirm step, so a breached one is replaced before it is typed twice.
  const breach = usePasswordBreachCheck(checkPasswordBreach);

  const pw       = form.password;
  const confirm  = form.confirm_password;
  const strength = strengthInfo(pw);
  const meetsPolicy = !!(strength?.ok);
  const displayNameOk = isValidDisplayName(form.display_name);
  const usernameOk  = isValidUsername(form.username);
  const confirmOk   = confirm === pw && pw !== "";
  // Off the home network with no token saved on Luna: there is nothing to type, so say where to set it up.
  const noDeviceToken = offLan && deviceTokenSet === false;
  const showDeviceTokenField = offLan && !noDeviceToken && (!deviceToken || tokenRefused);
  const usernameFieldError = usernamePolicyError(form.username);
  const displayNameFieldError = displayNamePolicyError(form.display_name);

  const setField = (name, value) => {
    setForm((f) => ({ ...f, [name]: value }));
    if (fieldError) setFieldError(null);
    if (formError) setFormError(null);
  };

  const authFields = [
    {
      id: "display_name",
      question: "What's your name?",
      hint: "Luna shows this name after you sign in. You can skip it.",
      name: "display_name",
      type: "text",
      placeholder: "e.g. Alex",
      autoComplete: "name",
      valid: displayNameOk,
      inlineError: displayNameFieldError,
    },
    {
      id: "username",
      question: "Pick a username",
      hint: "You sign in with this. Use 3 to 32 letters, numbers, dots, dashes, or underscores.",
      name: "username",
      type: "text",
      placeholder: "alex",
      autoComplete: "username",
      valid: usernameOk,
      // Show the rule as soon as they type something invalid — do not wait
      // until Create account fails at the last substep.
      inlineError: usernameFieldError,
    },
    {
      id: "password",
      question: "Choose a password",
      hint: PASSWORD_POLICY_HINT,
      name: "password",
      type: "password",
      placeholder: PASSWORD_FIELD_PLACEHOLDER,
      autoComplete: "new-password",
      valid: meetsPolicy,
      showStrength: true,
    },
    {
      id: "confirm_password",
      question: "Confirm your password",
      name: "confirm_password",
      type: "password",
      placeholder: "Re-enter your password",
      autoComplete: "new-password",
      valid: confirmOk,
    },
  ];
  if (showDeviceTokenField) {
    authFields.push({
      id: "device_token",
      question: "Device token",
      hint: "You are setting up from outside your home network, so Luna needs its device token. It is printed in the quick-start guide that came with your Luna.",
      name: "device_token",
      type: "text",
      placeholder: "****-****-****-****-****",
      autoComplete: "off",
      valid: isValidDeviceToken(form.device_token),
      inlineError: form.device_token.trim() && !isValidDeviceToken(form.device_token)
        ? "A device token has 20 letters and numbers."
        : null,
    });
  }

  const currentAuthField = authFields[authSubStep] || authFields[0];
  const isLastAuthSubStep = authSubStep === authFields.length - 1;
  const animateAuthSub = authSubAnimatedRef.current;

  // A sub-step swap that lands inside the step's own slide is already moving
  // with it: a second shared-axis slide on the same card drops frames (the
  // wizard's double-advance case). Past the entrance, every swap animates.
  const subStepAnimates = () => performance.now() - stepMountedAtRef.current > SLIDE_MS;

  const goSubNext = () => {
    haptic("selection");
    authSubAnimatedRef.current = subStepAnimates();
    setAuthSubDir("right");
    setAuthSubStep((s) => Math.min(s + 1, authFields.length - 1));
  };
  const goSubPrev = () => {
    haptic("selection");
    authSubAnimatedRef.current = subStepAnimates();
    setAuthSubDir("left");
    setAuthSubStep((s) => Math.max(s - 1, 0));
  };

  /** Jump back to the substep that owns a register/login failure. */
  const jumpToField = (fieldName) => {
    const idx = authFields.findIndex((f) => f.name === fieldName);
    if (idx < 0) return;
    authSubAnimatedRef.current = subStepAnimates();
    setAuthSubDir("left");
    setAuthSubStep(idx);
  };

  // Focus is sent immediately to the visible text entry box on mount and when
  // advancing between substeps.
  useEffect(() => {
    if (hasAdmin) return undefined;
    fieldInputRef.current?.focus?.();
  }, [authSubStep, hasAdmin]);

  const handleCreateAccount = async () => {
    if (submitting) return;
    // Final guard: never call register with a username/name lunad will reject.
    if (!usernameOk) {
      setFieldError(USERNAME_POLICY_HINT);
      jumpToField("username");
      return;
    }
    if (!displayNameOk) {
      setFieldError(displayNameFieldError || "That name is too long.");
      jumpToField("display_name");
      return;
    }
    setSubmitting(true);
    setFieldError(null);
    setFormError(null);
    let registered = false;
    try {
      const displayName = form.display_name.trim() || form.username.trim();
      const created = await register(form.username.trim(), displayName, pw, offLan ? normalizeDeviceToken(form.device_token) || undefined : undefined);
      registered = true;
      // Luna could not check the password against known breaches (no
      // internet, or the breach service is down). The account is created —
      // say so, so the first password is not an unchecked one by accident.
      if (created?.warning) {
        addToast({ type: "info", message: created.warning, duration: 10000 });
      }
      await login(form.username.trim(), pw);
      onContinue();
    } catch (err) {
      // Attribute Luna's own words to a field. The shown message adds what
      // failed and what to do next when she answered with only a status code.
      const said = err?.message || "";
      const failure = registered
        ? setupError(err, "Your account was created, but Luna couldn't sign you in. Try again in a moment.", "signing you in")
        : setupError(err, "Luna couldn't create your account. Your answers are still here, so try again in a moment.", "creating your account");
      // Luna refused the device token — reveal the field so it can be corrected.
      if (offLan && /token/i.test(said)) {
        setFieldError(failure);
        setTokenRefused(true);
        authSubAnimatedRef.current = true;
        setAuthSubDir("right");
        setAuthSubStep(authFields.length - (showDeviceTokenField ? 1 : 0));
      } else {
        const lower = said.toLowerCase();
        if (lower.includes("username") || lower.includes("user name")) {
          setFieldError(failure);
          jumpToField("username");
        } else if (lower.includes("password")) {
          setFieldError(failure);
          jumpToField("password");
        } else if (lower.includes("name") && !lower.includes("user")) {
          setFieldError(failure);
          jumpToField("display_name");
        } else {
          // Not attributed to any field: show it without shaking the
          // confirm field the user is left on.
          setFormError(failure);
        }
      }
      setSubmitting(false);
    }
  };

  const handleSubSubmit = async (e) => {
    e.preventDefault();
    if (submitting || breach.checkingFor(pw)) return;
    if (!currentAuthField.valid) {
      // Keep them on this field with a clear reason instead of advancing.
      if (currentAuthField.inlineError) {
        setFieldError(currentAuthField.inlineError);
      } else if (currentAuthField.name === "username") {
        setFieldError(USERNAME_POLICY_HINT);
      }
      return;
    }
    setFieldError(null);
    setFormError(null);
    if (currentAuthField.name === "password") {
      const verdict = await breach.run(pw);
      if (verdict === "breached") {
        setFieldError(breach.breachMessageFor(pw) || BREACHED_PASSWORD_MESSAGE);
        return;
      }
    }
    if (isLastAuthSubStep) {
      await handleCreateAccount();
    } else {
      goSubNext();
    }
  };

  // Luna already has an account — the wizard can't create another one.
  if (hasAdmin) {
    if (user) {
      const isAdmin = user.role === "admin";
      return (
        <div className="flex flex-col items-center text-center">
          <div className="mb-7 w-16 h-16 rounded-full border border-primary/20 flex items-center justify-center">
            <Check className="w-7 h-7 text-primary" strokeWidth={1.5} />
          </div>
          <h2 className="font-mono text-3xl font-normal text-primary mb-3">
            You&rsquo;re signed in
          </h2>
          <p className="text-primary text-sm leading-relaxed">
            Signed in as <InlinePill>{user.username}</InlinePill>
            {isAdmin
              ? ". You're an Admin on this Luna."
              : ". You're a Member. An Admin finishes setup and shares folders with you."}
          </p>
          <div className="mt-8">
            <Button
              variant="primary"
              onClick={() => {
                if (isAdmin) onContinue();
                else navigate("/");
              }}
              className="group px-9 py-4 font-mono"
            >
              {isAdmin ? "Continue" : "Go to Home"}
              <ArrowRight className="w-4 h-4" />
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex flex-col items-center text-center">
        <div className="mb-7 w-16 h-16 rounded-full border border-primary/20 flex items-center justify-center">
          <Lock className="w-7 h-7 text-primary" strokeWidth={1.5} />
        </div>
        <h2 className="font-mono text-3xl font-normal text-primary mb-3">Sign in to continue</h2>
        <p className="text-primary text-sm leading-relaxed">
          This Luna already has an account. Sign in with it to finish setup.
        </p>
        <div className="mt-8">
          <TextLink
            to="/login"
            surface="secondary"
            state={{ from: "/setup" }}
            className="font-mono text-sm underline underline-offset-4"
          >
            Sign in
          </TextLink>
        </div>
      </div>
    );
  }

  if (noDeviceToken) {
    return (
      <>
        <div className="mb-8">
          <h2 className="font-mono text-3xl font-normal text-primary">Create your account</h2>
        </div>
        <PageNotice variant="warning" className="mb-6">
          This Luna has no device token, so finish setup from the same network as Luna.
        </PageNotice>
        <Button variant="outline" surface="secondary" onClick={onRetryDeviceToken}>
          <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
          Try again
        </Button>
      </>
    );
  }

  return (
    <>
      {/* Header */}
      <div className="mb-8">
        <h2 className="font-mono text-3xl font-normal text-primary">Create your account</h2>
        {authSubStep === 0 && (
          <div className="mt-2 space-y-2">
            <p className="text-primary text-sm leading-relaxed font-sans">
              This is the first Admin account. An Admin manages people, drives, and settings.
            </p>
            <p className="text-primary text-sm leading-relaxed font-sans">
              Later, you can add people and choose which drives and folders each person can open.
            </p>
          </div>
        )}
      </div>

      {/* Substep progress */}
      <div className="w-full mb-8">
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-xs font-mono text-primary">
            {authSubStep + 1} of {authFields.length}
          </span>
        </div>
        <div className="flex gap-1.5">
          {authFields.map((f, i) => (
            <div key={f.id} className="flex-1 h-1 rounded-full bg-primary/15 overflow-hidden">
              <div
                className="m-progress-fill h-full surface-primary "
                style={{ width: i <= authSubStep ? "100%" : "0%" }}
              />
            </div>
          ))}
        </div>
      </div>

      <form onSubmit={handleSubSubmit} className="text-left">
        <ShakeTarget shake={fieldError?.message || fieldError}>
          <StepTransition
            key={`register-${authSubStep}`}
            step={`register-${authSubStep}`}
            animate={animateAuthSub}
            direction={authSubDir}
            oneShot
          >
            <FieldLabel
              htmlFor={currentAuthField.id}
              surface="secondary"
              className="text-xl mb-5 leading-snug"
            >
              {currentAuthField.question}
            </FieldLabel>

            {(currentAuthField.type === "password") ? (
              <div className="relative">
                <input
                  ref={fieldInputRef}
                  id={currentAuthField.id}
                  name={currentAuthField.name}
                  type={showPw ? "text" : "password"}
                  autoComplete={currentAuthField.autoComplete}
                  placeholder={currentAuthField.placeholder}
                  value={form[currentAuthField.name]}
                  onChange={(e) => setField(currentAuthField.name, e.target.value)}
                  disabled={submitting}
                  // Read-only (not disabled) while the breach check runs, so the
                  // password cannot change under it and focus stays put.
                  readOnly={breach.checkingFor(pw)}
                  autoFocus
                  className={cn(WIZARD_INPUT_CLASS, "pr-12")}
                />
                <button
                  type="button"
                  onClick={() => {
                    haptic("light");
                    setShowPw((v) => !v);
                  }}
                  className="absolute right-4 top-1/2 -translate-y-1/2 text-primary hover:text-primary m-state"
                  aria-label={showPw ? "Hide password" : "Show password"}
                >
                  {showPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            ) : (
              <input
                ref={fieldInputRef}
                id={currentAuthField.id}
                name={currentAuthField.name}
                type={currentAuthField.type}
                autoComplete={currentAuthField.autoComplete}
                placeholder={currentAuthField.placeholder}
                value={form[currentAuthField.name]}
                onChange={(e) => setField(
                  currentAuthField.name,
                  currentAuthField.name === "device_token"
                    ? formatDeviceTokenInput(e.target.value)
                    : e.target.value,
                )}
                disabled={submitting}
                autoFocus
                spellCheck={currentAuthField.name === "device_token" ? false : undefined}
                className={WIZARD_INPUT_CLASS}
                aria-invalid={Boolean(
                  (currentAuthField.name === "device_token" && fieldError) ||
                  currentAuthField.inlineError,
                )}
              />
            )}

            {/* Hide the short policy hint once the live strength checklist is showing —
                the ReqChips already cover length / letter / number. */}
            {currentAuthField.hint && !(currentAuthField.showStrength && strength) && !currentAuthField.inlineError && !(currentAuthField.name === "confirm_password" && confirm) && (
              <p className="mt-2.5 text-xs text-primary leading-relaxed">{currentAuthField.hint}</p>
            )}

            {currentAuthField.showStrength && strength && (
              <PasswordStrengthChecklist password={pw} />
            )}

            {currentAuthField.inlineError && (
              <p className="inline-block text-xs text-primary bg-error/20 border border-error/30 rounded-chip px-3 py-1 mt-2.5" role="alert">
                {currentAuthField.inlineError}
              </p>
            )}

            {currentAuthField.name === "confirm_password" && confirm && (
              <p
                className={`inline-flex items-center gap-1.5 text-xs text-primary border rounded-chip px-3 py-1 mt-2.5 ${
                  confirmOk ? "bg-success/20 border-success/30" : "bg-error/20 border-error/30"
                }`}
                role="status"
              >
                {confirmOk ? <Check className="w-3.5 h-3.5 text-success" /> : <X className="w-3.5 h-3.5 text-error" />}
                {confirmOk ? "Passwords match" : "Passwords don\u2019t match"}
              </p>
            )}
          </StepTransition>
        </ShakeTarget>

        {fieldError && fieldError !== currentAuthField.inlineError && (
          <SetupError error={fieldError} className="mt-6" />
        )}

        <SetupError error={formError} className="mt-6" />

        <div className="flex items-center gap-3 mt-8">
          {authSubStep > 0 && (
            <Button
              type="button"
              variant="outline"
              onClick={goSubPrev}
              disabled={submitting}
              className="shrink-0 px-4 py-4"
              aria-label="Back"
            >
              <ChevronLeft className="w-4 h-4" />
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            fullWidth
            loading={(submitting && isLastAuthSubStep) || breach.checkingFor(pw)}
            disabled={!currentAuthField.valid || submitting}
            className="group py-4 font-mono"
          >
            {isLastAuthSubStep ? (
              submitting ? "Creating account…" : "Create account"
            ) : (
              <>
                Continue
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </Button>
        </div>
      </form>
    </>
  );
}
AccountStep.propTypes = {
  hasAdmin: PropTypes.bool.isRequired,
  onContinue: PropTypes.func.isRequired,
  deviceToken: PropTypes.string,
  offLan: PropTypes.bool,
  deviceTokenSet: PropTypes.bool,
  onRetryDeviceToken: PropTypes.func,
};

// ─── STEP: Name ───────────────────────────────────────────────────────────────
function NameStep({ initialName, onFinish }) {
  const [name, setName] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const nameInputRef = useRef(null);

  useEffect(() => {
    nameInputRef.current?.focus?.();
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onFinish(trimmed);
    } catch (err) {
      setError(setupError(err, "Luna couldn't finish setup. Your name is still here, so try again in a moment.", "finishing setup"));
      setSaving(false);
    }
  };

  return (
    <>
      {/* Header */}
      <div className="mb-8">
        <h2 className="font-mono text-3xl font-normal text-primary">Name your Luna</h2>
        <p className="text-primary text-sm mt-2">
          You see this name when you open Luna. Give each Luna its own name.
        </p>
      </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="">
            <FormField id="luna_name" label="Name" hint="1-40 characters">
              <input
                ref={nameInputRef}
                id="luna_name"
                type="text"
                maxLength={40}
                autoComplete="off"
                placeholder="e.g. Family Luna"
                value={name}
                onChange={(e) => { setName(e.target.value); if (error) setError(null); }}
                disabled={saving}
                required
                autoFocus
                className={WIZARD_INPUT_CLASS}
              />
            </FormField>
          </div>

          {/* Inline error */}
          <SetupError error={error} />

          {/* Submit */}
          <div className="pt-2">
            <Button
              type="submit"
              variant="primary"
              fullWidth
              loading={saving}
              disabled={!name.trim() || saving}
              className="group py-4 font-mono"
            >
              {saving ? (
                "Finishing…"
              ) : (
                <>
                  Finish setup
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </Button>
          </div>
        </form>
    </>
  );
}
NameStep.propTypes = {
  initialName: PropTypes.string,
  onFinish: PropTypes.func.isRequired,
};

// ─── STEP: Done ───────────────────────────────────────────────────────────────
function DoneStep({ name, onGoDashboard }) {
  const buttonRef = useRef(null);

  useEffect(() => {
    haptic("success");
    buttonRef.current?.focus?.();
    const frame = requestAnimationFrame(() => {
      buttonRef.current?.focus?.();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const label = name || "Luna";
  return (
    <div className="flex flex-col items-center text-center">
      {/* Check circle */}
      <div className="mb-7 w-16 h-16 rounded-full border border-primary/20 flex items-center justify-center">
        <Check className="w-7 h-7 text-primary" strokeWidth={1.5} />
      </div>

      <h2 className="font-mono text-3xl font-normal text-primary mb-3">
        {label} is ready.
      </h2>
      <p className="text-primary text-sm leading-relaxed">
        Now plug in a USB drive. Luna does not change the drive until you tell it to.
      </p>

      {/* Discovery paths — where to find Luna after setup */}
      <DiscoveryPaths name={label} />

      <div className="mt-8">
        <Button
          ref={buttonRef}
          autoFocus
          variant="primary"
          onClick={() => {
            haptic("medium");
            onGoDashboard();
          }}
          className="group px-9 py-4 font-mono"
        >
          Go to dashboard
          <ArrowRight className="w-4 h-4" />
        </Button>
      </div>
    </div>
  );
}
DoneStep.propTypes = {
  name: PropTypes.string,
  onGoDashboard: PropTypes.func.isRequired,
};

// ─── Root: SetupPage ──────────────────────────────────────────────────────────

// Linear order of the wizard's main steps, used to derive the slide direction
// (forward -> slide from right, back -> slide from left) on step change.
const STEP_ORDER = [
  STEP.WELCOME,
  STEP.PREFLIGHT,
  STEP.ACCOUNT,
  STEP.NAME,
  STEP.DONE,
];

export default function SetupPage() {
  usePageTitle("Set up");
  const navigate = useNavigate();
  const location = useLocation();
  const { user, refresh } = useAuth();
  // null until saved progress is loaded — avoids flashing Welcome over a resume.
  const [step, setStep] = useState(null);
  const [transition, setTransition] = useState(/** @type {{ step: string | null, direction: "left" | "right" }} */ ({ step, direction: "right" }));
  if (step !== transition.step) {
    setTransition({
      step,
      direction: STEP_ORDER.indexOf(step) < STEP_ORDER.indexOf(transition.step) ? "left" : "right",
    });
  }
  const [hasAdmin, setHasAdmin] = useState(false);
  const [deviceName, setDeviceName] = useState("Luna");
  const { saveProgress, flushProgress } = useSetupProgress();
  const progressRef = useRef(/** @type {{ step?: string, stepData?: Record<string, unknown> }} */ ({}));
  const savingRef = useRef(false);
  const [advancing, setAdvancing] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [hydrated, setHydrated] = useState(false);
  const [offLan, setOffLan] = useState(false);
  const [deviceTokenSet, setDeviceTokenSet] = useState(null);
  const [statusCheck, setStatusCheck] = useState(0);
  const [deviceToken] = useState(() => readSetupTokenFromHash(location.hash));
  const consumedSetupTokenRef = useRef(false);
  // The resume effect below runs once on mount. useNavigate() returns a new
  // function whenever the pathname changes (it closes over it), so depending
  // on it aborted the in-flight resume read and left the wizard on its
  // loading card. The ref holds the latest navigate without re-running.
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  // Read the device token before the wizard renders and remove it from the
  // visible URL immediately. Query-string secrets are stripped, never accepted.
  useEffect(() => {
    if (consumedSetupTokenRef.current) return;
    const hasTokenFragment = hasSetupTokenInHash(location.hash);
    const legacyParams = new URLSearchParams(location.search);
    const hasLegacyToken = legacyParams.has("token");
    legacyParams.delete("token");
    if (!hasTokenFragment && !hasLegacyToken) return;
    consumedSetupTokenRef.current = true;
    navigate(
      {
        pathname: location.pathname,
        search: legacyParams.toString() ? `?${legacyParams.toString()}` : "",
        hash: stripSetupTokenFromHash(location.hash),
      },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);

  // During setup, ask lunad to read pairing details from the installer USB magazine when needed.
  useEffect(() => {
    if (!hydrated) return;
    postJson("/api/v1/setup/fetch-mag", {}).catch(() => {});
  }, [hydrated]);

  // Whether an account already exists (decides if the account step creates or
  // signs in). Re-checked whenever the signed-in user changes.
  useEffect(() => {
    const request = new AbortController();
    getJson("/api/v1/auth/status", { signal: request.signal, timeoutMs: STARTUP_TIMEOUT_MS })
      .then((data) => {
        if (request.signal.aborted) return;
        setHasAdmin(Boolean(data?.has_admin));
        setOffLan(Boolean(data?.setup_off_lan));
        setDeviceTokenSet(typeof data?.device_token_set === "boolean" ? data.device_token_set : null);
      })
      .catch(() => { /* offline — the account step will surface the error */ });
    return () => request.abort();
  }, [user, statusCheck]);

  // Restore wizard position from the device so a refresh mid-setup continues
  // where the user left off (same behavior as Sol). Runs once on mount: the
  // bounded reads fall back to the first step instead of holding the loading
  // card when Luna is restarting and does not answer.
  useEffect(() => {
    const request = new AbortController();
    const { signal } = request;
    (async () => {
      try {
        const setup = await getJson("/api/v1/setup", { signal, timeoutMs: STARTUP_TIMEOUT_MS });
        if (signal.aborted) return;
        if (setup?.name) setDeviceName(setup.name);

        if (setup?.setup_completed) {
          navigateRef.current("/", { replace: true });
          return;
        }

        const savedStep = setup?.current_step;
        const savedData = setup?.step_data && typeof setup.step_data === "object"
          ? setup.step_data
          : {};
        progressRef.current = {
          step: savedStep || STEP.WELCOME,
          stepData: savedData,
        };

        let next = savedStep || STEP.WELCOME;
        if (next === STEP.WELCOME && savedData.preflight_passed) next = STEP.ACCOUNT;
        // A wizard saved before the phrase step was dropped resumes at naming.
        if (next === "phrase") next = STEP.NAME;
        if (!STEP_ORDER.includes(next)) next = STEP.WELCOME;
        // "done" is only shown after a successful finish in this session.
        // A stale/partial record should resume at naming.
        if (next === STEP.DONE) next = STEP.NAME;
        // Read the signed-in person fresh: the `user` captured on mount may be from before sign-in finished.
        if (next === STEP.NAME || (next === STEP.ACCOUNT && savedData.account_completed)) {
          const me = user || await getJson("/api/v1/auth/me", { signal, timeoutMs: STARTUP_TIMEOUT_MS }).catch(() => null);
          if (signal.aborted) return;
          if (me) next = STEP.NAME;
          else {
            const status = await getJson("/api/v1/auth/status", { signal, timeoutMs: STARTUP_TIMEOUT_MS }).catch(() => null);
            if (signal.aborted) return;
            if (status?.has_admin) next = STEP.ACCOUNT;
          }
        }
        setStep(next);
      } catch (err) {
        // After the first account exists, setup reads are signed-in only. If an
        // admin exists but this browser isn't signed in, land on the account
        // step so they can sign in and finish — not Welcome. When Luna never
        // answered (status 0: unreachable or timed out), a second probe would
        // only double the wait, so land on Welcome straight away.
        if (signal.aborted) return;
        const status = /** @type {any} */ (err)?.status === 0
          ? null
          : await getJson("/api/v1/auth/status", { signal, timeoutMs: STARTUP_TIMEOUT_MS }).catch(() => null);
        if (signal.aborted) return;
        setStep(status?.has_admin ? STEP.ACCOUNT : STEP.WELCOME);
      } finally {
        if (!signal.aborted) setHydrated(true);
      }
    })();
    return () => request.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- resume once on mount
  }, []);

  useEffect(() => {
    const handler = (e) => {
      if (savingRef.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);

  const advanceStep = useCallback(
    /** @param {string} nextStep @param {Record<string, unknown>} [stepData] */
    async (nextStep, stepData) => {
      if (savingRef.current) return;
      const data = stepData || progressRef.current.stepData || {};
      setSaveError(null);
      savingRef.current = true;
      setAdvancing(true);
      try {
        await saveProgress(nextStep, data);
      } catch {
        // One retry covers a blip. If it fails again, say what Luna actually
        // said: a refusal from Luna is not a lost connection, and "check your
        // connection" would be a lie.
        try {
          await saveProgress(nextStep, data);
        } catch (retryErr) {
          setSaveError(setupError(
            retryErr,
            "Luna couldn't save your setup progress. You're still on the same step, so try again in a moment.",
            "saving your setup progress",
          ));
          return;
        }
      } finally {
        savingRef.current = false;
        setAdvancing(false);
      }
      progressRef.current = { step: nextStep, stepData: data };
      setStep(nextStep);
    },
    [saveProgress],
  );

  const handleBegin = useCallback(() => {
    const data = { ...(progressRef.current.stepData || {}), network_connected: true };
    advanceStep(STEP.PREFLIGHT, data);
  }, [advanceStep]);
  const handlePreflightPass = useCallback(() => {
    const data = { ...(progressRef.current.stepData || {}), preflight_passed: true };
    advanceStep(STEP.ACCOUNT, data);
  }, [advanceStep]);
  const handleAccountContinue = useCallback(() => {
    const data = { ...(progressRef.current.stepData || {}), account_completed: true };
    advanceStep(STEP.NAME, data);
  }, [advanceStep]);

  const handleFinish = useCallback(async (name) => {
    // Flush any in-flight progress save, then mark setup complete.
    await flushProgress();
    // Throws on failure so NameStep keeps its input and stays on the step.
    const saved = await postJson("/api/v1/setup", {
      name,
      setup_completed: true,
      current_step: STEP.DONE,
    });
    setDeviceName(saved?.name || name);
    // Refresh the auth context so RequireAuth sees setup_completed === true
    // and lets the post-setup navigation through.
    await refresh();
    setStep(STEP.DONE);
  }, [flushProgress, refresh]);

  // While loading, the card holds an invisible Welcome step (the usual first
  // step) so it is already the right size under the dot-matrix wave.
  const loading = !hydrated || step == null;
  const shownStep = loading ? STEP.WELCOME : step;

  let renderedStep;
  if (shownStep === STEP.WELCOME) {
    renderedStep = <WelcomeStep onBegin={handleBegin} advancing={advancing} />;
  } else if (shownStep === STEP.PREFLIGHT) {
    renderedStep = <PreflightStep onPass={handlePreflightPass} advancing={advancing} />;
  } else if (shownStep === STEP.ACCOUNT) {
    renderedStep = (
      <AccountStep
        hasAdmin={hasAdmin}
        onContinue={handleAccountContinue}
        deviceToken={deviceToken}
        offLan={offLan}
        deviceTokenSet={deviceTokenSet}
        onRetryDeviceToken={() => setStatusCheck((count) => count + 1)}
      />
    );
  } else if (shownStep === STEP.NAME) {
    renderedStep = <NameStep initialName={deviceName} onFinish={handleFinish} />;
  } else if (shownStep === STEP.DONE) {
    renderedStep = <DoneStep name={deviceName} onGoDashboard={() => navigate("/")} />;
  }

  // One persistent shell for the whole wizard. Because the SetupShell +
  // SetupCard (and thus the dot row in the header) survive step changes, the
  // active dot's width smoothly transitions (m-dot) and the card glides to its
  // new height as you move between steps — only the inner content remounts
  // and slides. Each step is content-only for this.
  return (
    <SetupShell>
      <SetupCard
        header={<StepDots steps={VISIBLE_STEPS} current={shownStep} className="mb-8" />}
        loading={loading}
        stepKey={shownStep}
        direction={transition.direction}
      >
        <SetupError error={saveError} className="mb-6" />
        {renderedStep}
      </SetupCard>
    </SetupShell>
  );
}
