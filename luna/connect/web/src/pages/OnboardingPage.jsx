import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronLeft,
  Copy,
  EthernetPort,
  Globe,
  HardDrive,
  Key,
  Loader2,
  Lock,
  MailOpen,
  Moon,
  Plug,
  Radio,
  Sparkles,
  Sun,
  User,
  X,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { api } from "../api.js";
import { CHECKOUT_CONTEXT_KEY, startCheckout, useCheckoutReturn } from "../billing/checkout.js";
import { Button } from "../components/ui/button.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { TermHint } from "../components/ui/Tooltip.jsx";
import { BackupPricingTable } from "../components/BackupPricingTable.jsx";
import { CheckoutButton } from "../components/CheckoutButton.jsx";
import { ProvisioningDomainAnimation } from "../components/ProvisioningDomainAnimation.jsx";
import { FinishingTransferAnimation } from "../components/FinishingTransferAnimation.jsx";
import { Input } from "../components/ui/input.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { useTheme } from "../context/ThemeContext.jsx";
import { useAnimatedHeight } from "../hooks/useAnimatedHeight.js";
import {
  meetsPasswordPolicy,
  PASSWORD_POLICY_HELPER,
  passwordChecks,
} from "../lib/passwordPolicy.js";
import {
  DEVICE_ONLINE_POLL_MS,
  fetchDeviceSetupReadiness,
} from "../lib/deviceOnline.js";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import { listenForEmailVerifiedCrossTab } from "../lib/emailVerifiedSync.js";
import { buildLunaSetupLink } from "../lib/lunaSetupLink.js";
import {
  formatDeviceToken,
  isValidDeviceToken,
} from "../lib/devicePairing.js";
import { cn } from "../lib/utils.js";

const VERIFY_POLL_MS = 2000;
const PAIR_POLL_MS = 2000;
const PAIRING_TIMEOUT_MS = 10 * 60 * 1000;

const OFFICIAL_STEPS = [
  { id: "welcome", label: "Welcome" },
  { id: "account", label: "Account" },
  { id: "code", label: "Pair" },
  { id: "domain", label: "Name" },
  { id: "backup", label: "Backup" },
  { id: "done", label: "Done" },
];

const DIY_STEPS = [
  { id: "account", label: "Account" },
  { id: "card", label: "Confirm" },
  { id: "diy-code", label: "Pair" },
  { id: "domain", label: "Name" },
  { id: "backup", label: "Backup" },
  { id: "done", label: "Done" },
];

const PROGRESS_KEY = "luna-connect-onboarding-progress";
const TOKEN_KEY = "luna-connect-onboarding-token";
const PUBLIC_ZONE = "luna.servers.libreloom.org";

/** Progress is stored per Luna: a suffixed key once the device or entry is known. */
function progressStorageKey(id) {
  return id ? `${PROGRESS_KEY}-${id}` : PROGRESS_KEY;
}

function readProgressKey(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Read this Luna's saved progress. The legacy single key is read once as a
 * fallback when no suffixed entry exists for the resumed device.
 */
function loadProgress(resumeDevice = "") {
  if (resumeDevice) {
    const own = readProgressKey(progressStorageKey(resumeDevice));
    if (own) return own;
  }
  return readProgressKey(PROGRESS_KEY);
}

function saveProgress(data) {
  try {
    // The device token is a credential: keep it in component state only.
    // The Connect device row may be resumed.
    const {
      deviceToken: _deviceToken,
      pairingId: _pairingId,
      ...rest
    } = data || {};
    const keyId = rest.entryId || rest.deviceId || rest.resumeDevice || "";
    localStorage.setItem(progressStorageKey(keyId), JSON.stringify(rest));
  } catch {
    /* storage unavailable */
  }
}

function clearProgress(id = "") {
  try {
    localStorage.removeItem(PROGRESS_KEY);
    if (id) localStorage.removeItem(progressStorageKey(id));
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * The Done step builds the setup link from the device token, so the token has
 * to survive a reload in this tab or the link loses its fragment. It lives in
 * sessionStorage only: it dies with the tab, never reaches localStorage, and
 * is stamped with the Luna it belongs to so one flow never adopts another's.
 */
function saveSessionToken(keyId, token) {
  try {
    if (!keyId) return;
    if (!token) {
      sessionStorage.removeItem(TOKEN_KEY);
      return;
    }
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ keyId, token }));
  } catch {
    /* storage unavailable */
  }
}

function loadSessionToken(keyId) {
  try {
    if (!keyId) return "";
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return "";
    const saved = JSON.parse(raw);
    return saved?.keyId === keyId ? String(saved.token || "") : "";
  } catch {
    return "";
  }
}

function emailOk(email) {
  return /^\S+@\S+\.\S+$/.test(email.trim());
}

const STRENGTH_LABEL = ["", "Weak", "Fair", "Good", "Strong"];
const STRENGTH_COLOR = ["", "bg-error", "bg-warning", "bg-warning", "bg-success"];
const STRENGTH_TEXT = ["", "text-error", "text-warning", "text-warning", "text-success"];

/** @param {{ score: number }} props */
function PasswordStrengthBar({ score }) {
  return (
    <div className="flex gap-1 mt-2.5" aria-hidden="true">
      {[1, 2, 3, 4].map((lvl) => (
        <div
          key={lvl}
          className={cn(
            "h-1 flex-1 rounded-full motion-safe:transition-all motion-safe:duration-300",
            lvl <= score ? STRENGTH_COLOR[score] : "bg-muted",
          )}
        />
      ))}
    </div>
  );
}

/** A single password requirement chip: green check when met, muted X when missing. */
/** @param {{ ok: boolean, label: string }} props */
function ReqChip({ ok, label }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 font-mono text-xs motion-safe:transition-colors motion-safe:duration-200",
        ok ? "text-success" : "text-muted-foreground",
      )}
    >
      {ok ? <Check className="w-3 h-3" aria-hidden="true" /> : <X className="w-3 h-3" aria-hidden="true" />}
      {label}
    </span>
  );
}

/** Live checklist + strength bar — mirrors Sol / Luna setup. */
/** @param {{ password: string }} props */
function PasswordRequirements({ password }) {
  const strength = passwordChecks(password);
  if (!password) return null;
  return (
    <div className="mt-1" aria-live="polite">
      <PasswordStrengthBar score={strength.score} />
      <div className="flex items-center justify-between mt-1.5">
        <p className={cn("text-xs font-mono", STRENGTH_TEXT[strength.score])}>
          {STRENGTH_LABEL[strength.score]}
        </p>
        <p className={cn("text-xs font-mono", strength.ok ? "text-success" : "text-muted-foreground")}>
          {strength.ok ? "✓ Acceptable" : "Not strong enough yet"}
        </p>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2">
        <ReqChip ok={strength.hasLength} label="12+ characters" />
        <ReqChip ok={strength.hasLetter} label="letters" />
        <ReqChip ok={strength.hasDigit} label="numbers" />
        <ReqChip ok={strength.hasSpecial} label="symbols" />
      </div>
    </div>
  );
}

function pathFromLocation(pathname) {
  if (pathname === "/diyonboarding" || pathname === "/register") return "diy";
  return "official";
}

function progressIndex(stepId, path) {
  const steps = path === "diy" ? DIY_STEPS : OFFICIAL_STEPS;
  const map = {
    welcome: "welcome",
    account: "account",
    verify: "account",
    card: "card",
    "diy-code": "diy-code",
    code: "code",
    pair: path === "diy" ? "diy-code" : "code",
    bind: "diy-code",
    domain: "domain",
    name: "domain",
    backup: "backup",
    copies: "backup",
    "plug-in": "done",
    done: "done",
  };
  const mapped = map[stepId] || (path === "diy" ? "account" : "welcome");
  const idx = steps.findIndex((s) => s.id === mapped);
  return idx < 0 ? 0 : idx;
}

function ProgressBar({ stepId, path }) {
  const steps = path === "diy" ? DIY_STEPS : OFFICIAL_STEPS;
  const step = progressIndex(stepId, path);
  return (
    <div className="flex items-center justify-center pt-10 pb-8 px-4" role="list" aria-label="Setup progress">
      {steps.map((s, i) => (
        <div key={s.id} className="flex items-center" role="listitem">
          <div className="flex flex-col items-center gap-2">
            <div
              className={cn(
                "relative flex items-center justify-center w-9 h-9 rounded-full text-xs font-mono motion-safe:transition-all motion-safe:duration-300",
                i < step
                  ? "bg-foreground text-background"
                  : i === step
                    ? "bg-foreground text-background scale-110 shadow-[0_0_0_5px_var(--ring-soft)]"
                    : "bg-muted text-muted-foreground",
              )}
              aria-current={i === step ? "step" : undefined}
            >
              {i < step ? (
                <Check className="w-4 h-4 animate-check-pop" />
              ) : (
                <span className={cn(i === step && "animate-fade-in")}>{i + 1}</span>
              )}
            </div>
            <span
              className={cn(
                "hidden sm:block text-[11px] font-mono motion-safe:transition-colors motion-safe:duration-300",
                i === step ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {s.label}
            </span>
          </div>
          {i < steps.length - 1 && (
            <div className="relative w-6 sm:w-12 h-0.5 mx-2 mb-0 sm:mb-6 bg-muted overflow-hidden rounded-full">
              <div
                className="absolute inset-y-0 left-0 bg-foreground motion-safe:transition-[width] motion-safe:duration-500 motion-safe:ease-[cubic-bezier(0.05,0.7,0.1,1)]"
                style={{ width: i < step ? "100%" : "0%" }}
              />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function ErrorBanner({ error }) {
  if (!error) return null;
  return (
    <div className="rounded-large-element bg-error/10 border-2 border-error/30 p-4 mb-8 animate-fade-in-up">
      <p className="text-sm text-error leading-relaxed">{error}</p>
    </div>
  );
}

/** @param {{ icon: import("react").ElementType, title: string, className?: string, fullWidth?: boolean, children?: import("react").ReactNode }} props */
function StepShell({ icon: Icon, title, className, fullWidth = false, children }) {
  return (
    <div className={cn("flex flex-col items-center text-center", fullWidth ? "w-[calc(100%+3rem)] sm:w-[calc(100%+6rem)] -mx-6 sm:-mx-12" : "w-full")}>
      <div className="w-14 h-14 rounded-full bg-muted flex items-center justify-center mb-6 animate-step-icon">
        <Icon size={26} className="text-foreground" strokeWidth={1.75} />
      </div>
      <h1 className="font-mono text-[1.75rem] leading-snug font-normal text-card-foreground tracking-tight mb-3 text-balance px-6 sm:px-12">
        {title}
      </h1>
      <div className={cn(fullWidth ? "w-full" : "w-full max-w-sm", className)}>
        {children}
      </div>
    </div>
  );
}

function resumeStepFromServer(path, serverStep, saved) {
  if (saved?.path === path && saved?.step) return saved.step;
  const step = (serverStep || "").trim();
  if (!step || step === "done") return path === "diy" ? "account" : "welcome";
  if (step === "name" || step === "copies") return step === "name" ? "domain" : "backup";
  if (step === "verify") return "account";
  if (step === "pair") return path === "diy" ? "diy-code" : "code";
  if (path === "diy" && (step === "code" || step === "oss-code" || step === "bind")) return "diy-code";
  if (path === "official" && step === "bind") return "code";
  return step;
}

function stepAfterBind(account, path) {
  if (account?.onboarding_hostname) return "backup";
  const resumed = resumeStepFromServer(path, account?.onboarding_step, null);
  if (resumed === "done") return "done";
  if (resumed === "backup") return "backup";
  return "domain";
}

export default function OnboardingPage() {
  const {
    isAuthenticated,
    ready: authReady,
    register,
    login,
    me,
    refresh,
    updateAccountEmail,
  } = useAuth();
  const { toggle } = useTheme();
  const navigate = useNavigate();
  const location = useLocation();
  const path = pathFromLocation(location.pathname);
  const initialSearch = new URLSearchParams(location.search);
  // Stripe returns the browser with only the session id in the address, so
  // add/resume context comes back from what checkout left in this browser.
  const checkoutContext = (() => {
    try {
      return JSON.parse(sessionStorage.getItem(CHECKOUT_CONTEXT_KEY) || "null");
    } catch {
      return null;
    }
  })();
  const returningFromCheckout = Boolean(initialSearch.get("checkout"));
  const addMode =
    initialSearch.get("add") === "1" || Boolean(returningFromCheckout && checkoutContext?.add);
  const resumeDevice =
    initialSearch.get("resume_device") ||
    (returningFromCheckout ? checkoutContext?.resumeDevice || "" : "");
  const [cancelledPayment] = useState(
    () => Boolean(checkoutContext && !returningFromCheckout),
  );
  useEffect(() => {
    if (!returningFromCheckout) {
      try {
        sessionStorage.removeItem(CHECKOUT_CONTEXT_KEY);
      } catch {
        /* already cleared */
      }
    }
    // One-shot read on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const isAddFresh = addMode && !resumeDevice;
  const saved = useRef(loadProgress(resumeDevice));
  const savedForThisLuna = Boolean(
    resumeDevice && saved.current?.deviceId && saved.current.deviceId === resumeDevice,
  );

  const [step, setStep] = useState(() => {
    const searchParams = new URLSearchParams(location.search);
    const previewParam = searchParams.get("preview") || searchParams.get("state");
    if (previewParam) return previewParam === "done" ? "done" : "plug-in";
    const stepParam = searchParams.get("step");
    if (stepParam) return stepParam;

    // Adding a new Luna always starts at the first step; another Luna's saved
    // progress must not carry it past pairing. A resume only picks up saved
    // progress that belongs to the device being resumed.
    if (isAddFresh) return path === "diy" ? "account" : "welcome";
    let local = saved.current?.path === path ? saved.current : null;
    if (resumeDevice) {
      local = savedForThisLuna && saved.current?.path === path ? saved.current : null;
    }
    if (path === "diy") {
      const resumed = resumeStepFromServer("diy", null, local);
      return resumed === "welcome" ? "account" : resumed || "account";
    }
    return resumeStepFromServer("official", null, local) || "welcome";
  });
  const [direction, setDirection] = useState("right");
  const [error, setError] = useState("");
  const [signedInEmailShake, setSignedInEmailShake] = useState("");
  const [tokenShake, setTokenShake] = useState("");
  const [nameShake, setNameShake] = useState("");
  const { outerRef, innerRef } = useAnimatedHeight();

  // The device token is restored for this tab and this Luna only, so a reload
  // keeps the setup link's `#token=` fragment. Done clears it.
  const [deviceToken, setDeviceToken] = useState("");
  // Prefill from the signed-in account on first paint when available; later seeding is step-entry only.
  const [email, setEmail] = useState(() => saved.current?.email || me?.email || "");
  const accountEmailVisitSeededRef = useRef(false);
  const [password, setPassword] = useState("");
  const [name, setName] = useState(
    isAddFresh || (resumeDevice && !savedForThisLuna) ? "" : saved.current?.name || "",
  );
  const [deviceId, setDeviceId] = useState(() => {
    if (returningFromCheckout && checkoutContext?.deviceId) return checkoutContext.deviceId;
    if (isAddFresh) return "";
    if (resumeDevice) return savedForThisLuna ? saved.current.deviceId : resumeDevice;
    return saved.current?.deviceId || "";
  });
  const [entryId, setEntryId] = useState(() => {
    // A fresh add starts with no entry: the previous Luna's saved entry id
    // must never be reused for checkout or minting. Only a resumed Luna may
    // adopt its own saved entry, or the entry the account lists for it.
    if (returningFromCheckout && checkoutContext?.entry_id) return checkoutContext.entry_id;
    if (isAddFresh && !resumeDevice) return "";
    if (savedForThisLuna && saved.current?.entryId) return saved.current.entryId;
    const entry = (me?.lunas || []).find(
      (item) => item?.device_id && item.device_id === (resumeDevice || saved.current?.deviceId || ""),
    );
    return entry?.entry_id || "";
  });
  const [hostname, setHostname] = useState(
    isAddFresh || (resumeDevice && !savedForThisLuna) ? "" : saved.current?.hostname || "",
  );
  const [loading, setLoading] = useState(false);
  const [pairingId, setPairingId] = useState("");
  const [pairingPhase, setPairingPhase] = useState("idle");
  const pairingStartedAtRef = useRef(0);
  const [isLoginMode, setIsLoginMode] = useState(false);
  const [authSubStep, setAuthSubStep] = useState(0);
  const [authSubDir, setAuthSubDir] = useState("right");
  const [copied, setCopied] = useState("");
  const [checkingVerification, setCheckingVerification] = useState(false);
  const [resendState, setResendState] = useState("idle");
  const [cooldown, setCooldown] = useState(0);
  const verifyAdvanceLock = useRef(false);

  const [readiness, setReadiness] = useState({
    online: false,
    has_tunnel: false,
    domain_ready: false,
    reachable: false,
    hostname: "",
    ready: false,
  });
  const [devReadinessOverride, setDevReadinessOverride] = useState(() => {
    const searchParams = new URLSearchParams(location.search);
    const previewParam = searchParams.get("preview") || searchParams.get("state");
    if (previewParam === "offline" || previewParam === "plug-in") {
      return { online: false, has_tunnel: false, domain_ready: false, reachable: false, ready: false };
    }
    if (previewParam === "provisioning" || previewParam === "domain") {
      return { online: true, has_tunnel: false, domain_ready: false, reachable: false, ready: false };
    }
    if (previewParam === "finishing" || previewParam === "connecting") {
      return { online: true, has_tunnel: true, domain_ready: true, reachable: false, ready: false };
    }
    if (previewParam === "done" || previewParam === "connected") {
      return { online: true, has_tunnel: true, domain_ready: true, reachable: true, ready: true };
    }
    return null;
  });
  const activeReadiness = devReadinessOverride ?? readiness;

  // Keep the token for this tab, so a reload still fills the setup link's
  // fragment, and pick it back up for the same Luna only. A half-typed token
  // is not worth restoring, so only a complete one is saved.
  const flowKey = entryId || deviceId || resumeDevice || "";
  useEffect(() => {
    if (!deviceToken) {
      const restored = loadSessionToken(flowKey);
      if (restored) setDeviceToken(restored);
      return;
    }
    if (isValidDeviceToken(deviceToken)) saveSessionToken(flowKey, deviceToken);
  }, [deviceToken, flowKey]);

  const emailVerified = Boolean(me?.email_verified);

  const goTo = useCallback((next, dir = "right") => {
    setDirection(dir);
    setStep(next);
  }, []);

  const goToFinish = useCallback(async (idOverride) => {
    try {
      const status = await fetchDeviceSetupReadiness(api, idOverride || deviceId);
      setReadiness(status);
      if (status.hostname && !hostname) setHostname(status.hostname);
      goTo(status.ready ? "done" : "plug-in");
    } catch {
      goTo("plug-in");
    }
  }, [deviceId, hostname, goTo]);

  const entryForDevice = useCallback((account, id) => {
    if (!account || !id) return null;
    return (account.lunas || []).find((item) => item?.device_id === id) || null;
  }, []);

  const seedFromOnboardingAccount = useCallback((account) => {
    if (!account) return;
    if (isAddFresh) return;
    if (resumeDevice) {
      const entry = entryForDevice(account, resumeDevice);
      if (entry?.entry_id) setEntryId(entry.entry_id);
      if (account.onboarding_device_id === resumeDevice) {
        setDeviceId(resumeDevice);
        if (account.onboarding_hostname) {
          setHostname(account.onboarding_hostname);
          const sub = account.onboarding_hostname.split(".")[0];
          if (sub) setName(sub);
        }
        return;
      }
      if (entry?.hostname) {
        setHostname(entry.hostname);
        const sub = entry.hostname.split(".")[0];
        if (sub) setName(sub);
      }
      return;
    }
    if (account.onboarding_device_id) setDeviceId(account.onboarding_device_id);
    const ownEntry = entryForDevice(account, account.onboarding_device_id || deviceId);
    if (ownEntry?.entry_id) setEntryId(ownEntry.entry_id);
    if (account.onboarding_hostname) {
      setHostname(account.onboarding_hostname);
      const sub = account.onboarding_hostname.split(".")[0];
      if (sub) setName(sub);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryForDevice, isAddFresh, resumeDevice]);

  /**
   * Whether pairing can be skipped for the Luna being set up. Adding a new Luna
   * never skips because another Luna is bound; resuming the same device skips
   * only when that device is the bound or onboarding device, or local progress
   * for that device already passed pairing.
   */
  const shouldSkipCodeEntry = useCallback((account) => {
    if (isAddFresh) return false;
    if (resumeDevice) {
      if (account?.onboarding_device_id === resumeDevice
        && (account?.has_bound_device || account?.skip_code_entry)) {
        return true;
      }
      const entry = entryForDevice(account, resumeDevice);
      if (entry && (entry.has_bound_device || entry.onboarding_hostname || entry.hostname)) return true;
      if (entry && account?.onboarding_device_id === resumeDevice) return true;
      const local = saved.current;
      if (local?.deviceId === resumeDevice
        && ["domain", "name", "backup", "plug-in", "done"].includes(local.step || "")) {
        return true;
      }
      return false;
    }
    return Boolean(account?.has_bound_device || account?.skip_code_entry);
  }, [entryForDevice, isAddFresh, resumeDevice]);

  const persistServerProgress = useCallback(
    async (nextStep) => {
      if (!isAuthenticated || !emailVerified) return;
      try {
        const body = { path, step: nextStep };
        const knownDevice = deviceId || resumeDevice;
        if (knownDevice) body.device_id = knownDevice;
        await api("/api/v1/onboarding/progress", {
          method: "POST",
          body: JSON.stringify(body),
        });
      } catch {
        /* local progress still saved */
      }
    },
    [isAuthenticated, emailVerified, path, deviceId, resumeDevice],
  );

  useEffect(() => {
    if (step === "welcome" && !email) return;
    // A fresh add has no Luna of its own yet: saving now would key the
    // welcome state under whatever ids are still empty or stale, and could
    // overwrite the previous Luna's saved progress in this browser.
    if (isAddFresh && !resumeDevice && !deviceId && !entryId) return;
    saveProgress({
      step,
      path,
      email,
      name,
      deviceId,
      hostname,
      entryId,
      resumeDevice,
    });
  }, [step, path, email, name, deviceId, hostname, entryId, resumeDevice, isAddFresh]);

  useEffect(() => {
    if (step === "welcome" || step === "account" || step === "verify" || step === "plug-in") return;
    persistServerProgress(step);
  }, [step, persistServerProgress]);

  useEffect(() => {
    if (step !== "plug-in") return undefined;

    let cancelled = false;

    async function checkReady() {
      try {
        const status = await fetchDeviceSetupReadiness(api, deviceId);
        if (!cancelled) {
          setReadiness(status);
          if (status.hostname && !hostname) setHostname(status.hostname);
          if (status.ready) goTo("done");
        }
      } catch {
        /* keep waiting */
      }
    }

    checkReady();
    const timer = setInterval(checkReady, DEVICE_ONLINE_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [step, deviceId, hostname, goTo]);

  useEffect(() => {
    if (!isAuthenticated || !me) return;
    // Adding a new Luna never reconciles to another Luna's server progress.
    if (isAddFresh) return;
    if (resumeDevice) {
      const entry = entryForDevice(me, resumeDevice);
      const entryPath = entry?.onboarding_path;
      if (entryPath && entryPath !== path) return;
      if (!entryPath && me.onboarding_path && me.onboarding_path !== path
        && me.onboarding_device_id === resumeDevice) return;

      seedFromOnboardingAccount(me);

      const codeSteps = ["code", "diy-code", "bind"];
      const atDefaultEntry = step === (path === "diy" ? "account" : "welcome");
      const serverStep = entry?.onboarding_step
        || (me.onboarding_device_id === resumeDevice ? me.onboarding_step : "");
      const accountForStep = entry?.hostname
        ? { ...me, onboarding_hostname: entry.hostname, onboarding_step: serverStep }
        : { ...me, onboarding_step: serverStep };

      if (shouldSkipCodeEntry(me) && (codeSteps.includes(step) || atDefaultEntry)) {
        const after = stepAfterBind(accountForStep, path);
        // stepAfterBind defaults to the name step; a resumed step past pairing wins.
        const resumedStep = serverStep && serverStep !== "done"
          ? resumeStepFromServer(path, serverStep, null)
          : "";
        goTo(["domain", "backup", "done", "plug-in"].includes(resumedStep) ? resumedStep : after);
        return;
      }

      if (!serverStep || serverStep === "done") return;
      const resumed = resumeStepFromServer(path, serverStep, null);
      if (!resumed || resumed === step) return;
      const shouldReconcile =
        atDefaultEntry ||
        (codeSteps.includes(step) && resumed !== step) ||
        (step === "domain" && resumed === "backup");
      if (shouldReconcile) goTo(resumed);
      return;
    }
    if (me.onboarding_path && me.onboarding_path !== path) return;

    seedFromOnboardingAccount(me);

    const codeSteps = ["code", "diy-code", "bind"];
    const atDefaultEntry = step === (path === "diy" ? "account" : "welcome");

    if (shouldSkipCodeEntry(me) && codeSteps.includes(step)) {
      goTo(stepAfterBind(me, path));
      return;
    }

    if (!me.onboarding_step || me.onboarding_step === "done") return;
    const resumed = resumeStepFromServer(path, me.onboarding_step, null);
    if (!resumed || resumed === step) return;
    const shouldReconcile =
      atDefaultEntry ||
      (codeSteps.includes(step) && resumed !== step) ||
      (step === "domain" && resumed === "backup");
    if (shouldReconcile) {
      goTo(resumed);
    }
    // Reconcile once when auth/me loads; avoid fighting mid-flow navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated, me?.onboarding_step, me?.onboarding_path, me?.has_bound_device, me?.skip_code_entry, me?.lunas]);

  // Prefill the change-email field once when entering the account step — never on empty edits.
  useEffect(() => {
    if (step !== "account") {
      accountEmailVisitSeededRef.current = false;
      return;
    }
    if (accountEmailVisitSeededRef.current) return;
    if (!isAuthenticated || emailVerified || !me?.email) return;
    accountEmailVisitSeededRef.current = true;
    setEmail((current) => current || me.email);
  }, [step, isAuthenticated, emailVerified, me?.email]);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  async function startPairing() {
    const res = await api("/api/v1/devices/pair", {
      method: "POST",
      body: JSON.stringify({ device_token: formatDeviceToken(deviceToken) }),
    });
    if (!res.pairing_id) throw new Error("Luna Connect could not start pairing. Try again.");
    if (res.entry_id) setEntryId(res.entry_id);
    if (res.device_id) setDeviceId(res.device_id);
    setDeviceToken(formatDeviceToken(deviceToken));
    setPairingId(res.pairing_id);
    pairingStartedAtRef.current = Date.now();
    setPairingPhase("waiting");
  }

  async function cancelPairing() {
    if (!pairingId) return;
    setError("");
    setLoading(true);
    try {
      await api(`/api/v1/devices/pair/${encodeURIComponent(pairingId)}`, { method: "DELETE" });
      setPairingId("");
      setPairingPhase("idle");
    } catch (err) {
      setError(err.message || "Luna Connect could not cancel pairing. Try again.");
    } finally {
      setLoading(false);
    }
  }

  async function mintDiyToken(entryOverride) {
    const knownEntry = entryOverride || entryId;
    const minted = await api("/api/v1/account/diy-token", {
      method: "POST",
      body: JSON.stringify(knownEntry ? { entry_id: knownEntry } : {}),
      cache: "no-store",
    });
    if (!minted.device_token) {
      throw new Error("Luna Connect could not make a device token. Try again.");
    }
    setDeviceToken(formatDeviceToken(minted.device_token));
    if (minted.device_id) setDeviceId(minted.device_id);
    if (minted.entry_id) setEntryId(minted.entry_id);
    setPairingId("");
    setPairingPhase("idle");
    goTo("diy-code");
  }

  async function finishDiyVerify(extra) {
    // A completed activation checkout may already carry this Luna's token.
    const carriedToken = extra?.device_token || "";
    if (carriedToken) {
      setDeviceToken(formatDeviceToken(carriedToken));
      if (extra.device_id) setDeviceId(extra.device_id);
      if (extra.entry_id) setEntryId(extra.entry_id);
    }
    const account = await refresh();
    if (shouldSkipCodeEntry(account)) {
      seedFromOnboardingAccount(account);
      goTo(stepAfterBind(account, path));
      return;
    }
    if (carriedToken || deviceToken) {
      goTo("diy-code");
      return;
    }
    await mintDiyToken(extra?.entry_id);
  }

  // Landing on the DIY token screen after a reload loses the minted token
  // from state. Fetch it back for this Luna instead of stranding the person
  // on an editable empty field.
  const diyTokenFetchTried = useRef(false);
  useEffect(() => {
    if (path !== "diy" || step !== "diy-code" || deviceToken || diyTokenFetchTried.current) return;
    diyTokenFetchTried.current = true;
    mintDiyToken(entryId || checkoutContext?.entry_id).catch((err) =>
      setError(err.message || "Could not show the device token. Try again."),
    );
    // Run once when the step mounts; entryId is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, path]);

  async function afterDiyAccount(account) {
    const current = account || me;
    if (shouldSkipCodeEntry(current)) {
      seedFromOnboardingAccount(current);
      goTo(stepAfterBind(current, path));
      return;
    }
    // The $1 check is per Luna. A new Luna is charged even when the account
    // was verified for another Luna; only a resumed Luna keeps the old skip.
    const maySkipCardCheck = resumeDevice
      ? Boolean((current?.lunas || []).find((item) => item?.device_id === resumeDevice)?.card_checked)
      : !addMode;
    if (current?.human_verified && maySkipCardCheck) {
      await finishDiyVerify();
      return;
    }
    if (current?.stripe_enabled) {
      goTo("card");
      return;
    }
    // No Stripe on this site (local test setup): the check passes at once.
    const res = await startCheckout("card_check", "diyonboarding", entryId || undefined);
    if (res.done) await finishDiyVerify(res);
  }

  const checkout = useCheckoutReturn(async (kind, extra) => {
    setError("");
    try {
      if (extra?.entry_id) setEntryId(extra.entry_id);
      if (extra?.device_id) setDeviceId(extra.device_id);
      if (extra?.device_token) setDeviceToken(formatDeviceToken(extra.device_token));
      if (kind === "card_check") await finishDiyVerify(extra);
      else if (kind === "backup") {
        const account = await refresh();
        const resolvedDeviceId =
          extra?.device_id ||
          deviceId ||
          (account?.lunas || []).find(
            (item) => item?.entry_id && item.entry_id === (extra?.entry_id || entryId),
          )?.device_id ||
          "";
        if (resolvedDeviceId) setDeviceId(resolvedDeviceId);
        await goToFinish(resolvedDeviceId);
      }
    } catch (err) {
      setError(err.message);
    }
  });

  async function afterOfficialAccount() {
    const account = await refresh();
    if (shouldSkipCodeEntry(account)) {
      seedFromOnboardingAccount(account);
      goTo(stepAfterBind(account, path));
      return;
    }
    goTo("code");
  }

  async function continueAfterVerification(account) {
    if (path === "diy") {
      await afterDiyAccount(account);
      return;
    }
    await afterOfficialAccount();
  }

  /**
   * Leave the inbox-wait step once email is confirmed.
   * Refresh from the server first (no optimistic mark) so polling does not
   * re-run this effect mid-flight and cancel the advance.
   */
  async function advancePastVerify() {
    if (verifyAdvanceLock.current) return;
    verifyAdvanceLock.current = true;
    setError("");
    try {
      const account = await refresh();
      if (!account?.email_verified) {
        verifyAdvanceLock.current = false;
        return;
      }
      await continueAfterVerification(account);
    } catch (err) {
      verifyAdvanceLock.current = false;
      throw err;
    }
  }

  // Poll / auto-advance off verify. Also runs when already verified (Back to Setup).
  useEffect(() => {
    if (step !== "verify") {
      verifyAdvanceLock.current = false;
      return undefined;
    }
    let cancelled = false;

    const checkVerified = async () => {
      if (cancelled || verifyAdvanceLock.current) return;
      try {
        const status = await api("/api/v1/account/verification-status");
        if (cancelled || !status.email_verified) return;
        await advancePastVerify();
      } catch {
        /* keep waiting */
      }
    };

    if (emailVerified) {
      advancePastVerify().catch((err) => {
        if (!cancelled) {
          setError(err.message || "Could not continue. Try again.");
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const pollWhenVisible = () => {
      if (document.visibilityState === "visible") checkVerified();
    };

    checkVerified();
    const timer = setInterval(pollWhenVisible, VERIFY_POLL_MS);
    const stopCrossTab = listenForEmailVerifiedCrossTab(checkVerified);
    document.addEventListener("visibilitychange", pollWhenVisible);
    window.addEventListener("focus", pollWhenVisible);

    return () => {
      cancelled = true;
      clearInterval(timer);
      stopCrossTab();
      document.removeEventListener("visibilitychange", pollWhenVisible);
      window.removeEventListener("focus", pollWhenVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, emailVerified, refresh]);

  // The account starts the attempt; Luna claims it when it sees the same
  // device token. Keep this page open until that claim lands.
  useEffect(() => {
    const pairingStep = step === "code" || step === "diy-code" || step === "bind";
    if (!pairingId || pairingPhase !== "waiting" || !pairingStep) return undefined;
    let cancelled = false;
    let timer = null;

    const failPairing = (message) => {
      if (cancelled) return;
      setPairingPhase("error");
      setError(message);
    };

    const poll = async () => {
      if (cancelled) return;
      if (Date.now() - pairingStartedAtRef.current >= PAIRING_TIMEOUT_MS) {
        failPairing("This pairing expired before Luna answered. Check that Luna is plugged in and online, then start again.");
        return;
      }
      try {
        const status = await api(`/api/v1/devices/pair/${encodeURIComponent(pairingId)}`);
        if (cancelled) return;
        if (status.status === "bound") {
          if (!status.device_id) {
            failPairing("Luna Connect could not finish pairing. Start again.");
            return;
          }
          setDeviceId(status.device_id);
          if (status.entry_id) setEntryId(status.entry_id);
          setPairingPhase("bound");
          await refresh().catch(() => {});
          if (!cancelled) goTo("domain");
          return;
        }
        if (status.status === "expired") {
          failPairing("Pairing closed. Open pairing again from the Lunas page.");
          return;
        }
        if (status.status === "unbound") {
          failPairing("This pairing expired before Luna answered. Check that Luna is plugged in and online, then start again.");
          return;
        }
        if (status.status !== "waiting") {
          failPairing("Luna Connect could not check this pairing. Start again.");
          return;
        }
        timer = setTimeout(poll, PAIR_POLL_MS);
      } catch (err) {
        if (cancelled) return;
        if (err?.status && err.status >= 400 && err.status < 500) {
          failPairing(err.message || "This pairing is no longer active. Start again.");
          return;
        }
        timer = setTimeout(poll, PAIR_POLL_MS);
      }
    };

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pairingId, pairingPhase, step, refresh, goTo]);

  const authFields = isLoginMode
    ? [
        {
          id: "onb-email",
          question: "What's your email address?",
          hint: "The one you used for Luna Connect.",
          value: email,
          setValue: setEmail,
          type: "email",
          placeholder: "you@example.com",
          autoComplete: "username",
          valid: emailOk(email),
        },
        {
          id: "onb-password",
          question: "And your password?",
          value: password,
          setValue: setPassword,
          type: "password",
          placeholder: "Your password",
          autoComplete: "current-password",
          valid: password.length > 0,
        },
      ]
    : [
        {
          id: "onb-email",
          question: "What's your email address?",
          hint: "You use it to sign in to Luna Connect. Your account on Luna is a separate account.",
          value: email,
          setValue: setEmail,
          type: "email",
          placeholder: "you@example.com",
          autoComplete: "username",
          valid: emailOk(email),
        },
        {
          id: "onb-password",
          question: "Choose a password",
          hint: PASSWORD_POLICY_HELPER,
          value: password,
          setValue: setPassword,
          type: "password",
          placeholder: "Password",
          autoComplete: "new-password",
          valid: meetsPasswordPolicy(password),
          showPasswordRequirements: true,
        },
      ];

  const currentAuthField = authFields[authSubStep] || authFields[0];
  const isLastAuthSubStep = authSubStep === authFields.length - 1;

  const handleAuth = async (e) => {
    e.preventDefault();
    if (!currentAuthField.valid || loading) return;
    if (!isLastAuthSubStep) {
      if (!isLoginMode && authSubStep === 0) {
        setError("");
        setLoading(true);
        try {
          await api("/api/v1/account/check-email", {
            method: "POST",
            body: JSON.stringify({ email: email.trim() }),
          });
          setAuthSubDir("right");
          setAuthSubStep((s) => s + 1);
        } catch (err) {
          setError(err.message || "Could not continue. Check your details and try again.");
        } finally {
          setLoading(false);
        }
        return;
      }
      setError("");
      setAuthSubDir("right");
      setAuthSubStep((s) => s + 1);
      return;
    }
    setError("");
    setLoading(true);
    try {
      const account = isLoginMode
        ? await login(email.trim(), password)
        : await register(email.trim(), password);
      if (!account?.email_verified) {
        goTo("verify");
        return;
      }
      await continueAfterVerification(account);
    } catch (err) {
      setError(err.message || "Could not continue. Check your details and try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = async (label, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(""), 2000);
    } catch {
      setError("Could not copy. Select the text and copy it yourself.");
    }
  };

  // Once a Luna is paired, Back never returns to the pairing step: that would
  // have to disconnect it, which removes its address and tunnel.
  const linked = Boolean(
    pairingPhase === "bound" || deviceId
    || (!isAddFresh && me?.has_bound_device)
    || (resumeDevice && shouldSkipCodeEntry(me)),
  );
  const backStep = () => {
    const officialBack = {
      account: "welcome",
      verify: "account",
      code: "account",
      domain: "code",
      backup: "domain",
      "plug-in": "backup",
      done: "backup",
    };
    const diyBack = {
      account: "account",
      verify: "account",
      card: "account",
      "diy-code": "account",
      domain: "diy-code",
      backup: "domain",
      "plug-in": "backup",
      done: "backup",
    };
    const back = path === "diy" ? diyBack : officialBack;
    return back[step] || (path === "diy" ? "account" : "welcome");
  };
  const backPastLink = linked && ["code", "diy-code", "bind"].includes(backStep());

  const handleBack = () => {
    setError("");
    if (step === "welcome" || (path === "diy" && step === "account" && authSubStep === 0)) {
      if (isAuthenticated) navigate("/");
      return;
    }
    if (step === "account" && authSubStep > 0) {
      setAuthSubDir("left");
      setAuthSubStep((s) => s - 1);
      return;
    }
    if (backPastLink) return;
    goTo(backStep(), "left");
  };

  const renderWelcome = () => (
    <StepShell icon={Sparkles} title={isAuthenticated && isAddFresh ? "Set up another Luna" : "Set up your Luna"}>
      <div className="space-y-2 mb-10 text-left">
        <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
          {isAuthenticated && isAddFresh
            ? "You are signed in. Continue to pair the next Luna by entering its device token."
            : "Using Luna Connect is the recommended way to set up Luna."}
        </p>
        <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
          To set up Luna without Luna Connect, follow &quot;Set up without Luna Connect&quot; in the guide in this
          Luna&apos;s box.
        </p>
      </div>
      <Button
        size="lg"
        className="w-full"
        onClick={() => {
          setAuthSubStep(0);
          goTo("account");
        }}
      >
        Get started <ArrowRight className="w-5 h-5" />
      </Button>
    </StepShell>
  );

  const renderAccount = () => (
    <StepShell
      icon={User}
      title={isLoginMode ? "Welcome back" : path === "diy" ? "Set up your own hardware" : "Create your account"}
    >
      <div className="w-full mb-10">
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-xs font-mono text-muted-foreground">
            {authSubStep + 1} of {authFields.length}
          </span>
          <button
            type="button"
            onClick={() => {
              setIsLoginMode(!isLoginMode);
              setError("");
              setAuthSubStep(0);
              setAuthSubDir("left");
            }}
            className="text-xs text-muted-foreground hover:text-card-foreground underline underline-offset-4 motion-safe:transition-colors"
          >
            {isLoginMode ? "Need an account? Register" : "Already have an account? Sign in"}
          </button>
        </div>
        <div className="flex gap-1.5">
          {authFields.map((f, i) => (
            <div key={f.id} className="flex-1 h-1 rounded-full bg-muted overflow-hidden">
              <div
                className="h-full bg-foreground motion-safe:transition-[width] motion-safe:duration-500"
                style={{ width: i <= authSubStep ? "100%" : "0%" }}
              />
            </div>
          ))}
        </div>
      </div>
      <form onSubmit={handleAuth} className="w-full text-left">
        <ShakeTarget shake={error} loading={loading}>
          <div
            key={`${isLoginMode ? "login" : "register"}-${authSubStep}`}
            className={cn(authSubDir === "left" ? "slide-in-from-left-pop" : "slide-in-from-right-pop")}
            style={{ animationDuration: "300ms", animationFillMode: "both" }}
          >
            <label htmlFor={currentAuthField.id} className="block font-mono text-xl text-card-foreground mb-5 leading-snug">
              {currentAuthField.question}
            </label>
            <Input
              id={currentAuthField.id}
              type={currentAuthField.type}
              value={currentAuthField.value}
              onChange={(e) => currentAuthField.setValue(e.target.value)}
              placeholder={currentAuthField.placeholder}
              autoComplete={currentAuthField.autoComplete}
              autoFocus
            />
            {/* Hide the short policy helper once live requirement chips are showing. */}
            {currentAuthField.hint &&
              !(currentAuthField.showPasswordRequirements && currentAuthField.value) && (
              <p className="mt-2.5 text-xs text-muted-foreground leading-relaxed">{currentAuthField.hint}</p>
            )}
            {currentAuthField.showPasswordRequirements && (
              <PasswordRequirements password={currentAuthField.value} />
            )}
          </div>
        </ShakeTarget>
        <Button
          type="submit"
          size="lg"
          className="w-full mt-8"
          loading={loading}
          disabled={!currentAuthField.valid}
        >
          {isLastAuthSubStep ? (isLoginMode ? "Sign in" : "Create account") : "Continue"}
          <ArrowRight className="w-4 h-4" />
        </Button>
      </form>
      {!isLoginMode && path === "diy" ? (
        <p className="text-sm text-muted-foreground leading-relaxed mt-4 text-left">
          After you verify your email, a $1 card check on Stripe confirms your card before we show your device token.
        </p>
      ) : null}
    </StepShell>
  );

  const renderSignedInAccount = () => {
    const resumeEntry = resumeDevice
      ? (me?.lunas || []).find((item) => item?.device_id === resumeDevice) || null
      : null;
    const cardCheckedThisLuna = resumeDevice
      ? Boolean(resumeEntry?.card_checked)
      : Boolean(me?.human_verified);
    if (!emailVerified) {
      return (
        <StepShell icon={User} title="Change your email address">
          <p className="text-muted-foreground text-sm leading-relaxed mb-6 text-pretty">
            We need to verify your email before setup continues. Fix the address here if there is a typo.
          </p>
          <form
            className="space-y-4 text-left"
            onSubmit={async (event) => {
              event.preventDefault();
              const nextEmail = email.trim();
              if (!emailOk(nextEmail)) {
                setError("Enter a valid email address.");
                setSignedInEmailShake("Enter a valid email address.");
                return;
              }
              setError("");
              setSignedInEmailShake("");
              setLoading(true);
              try {
                if (nextEmail !== me?.email) {
                  await updateAccountEmail(nextEmail, "onboarding");
                }
                goTo("verify");
              } catch (err) {
                const message = err.message || "Could not update your email. Check it and try again.";
                setError(message);
                setSignedInEmailShake(message);
              } finally {
                setLoading(false);
              }
            }}
          >
            <ShakeTarget shake={signedInEmailShake} loading={loading}>
              <div>
                <label htmlFor="signed-in-email" className="block font-mono text-xl text-card-foreground mb-3 leading-snug">
                  Email address
                </label>
                <Input
                  id="signed-in-email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="email"
                  placeholder="you@example.com"
                />
              </div>
            </ShakeTarget>
            <Button
              type="submit"
              size="lg"
              className="w-full"
              loading={loading}
              disabled={!emailOk(email)}
            >
              {email.trim() === me?.email
                ? "Continue to verification"
                : "Update email and send link"}
            </Button>
          </form>
        </StepShell>
      );
    }

    return (
      <StepShell icon={User} title="Continue with your account">
        <p className="text-muted-foreground text-sm leading-relaxed mb-6 text-pretty">
          {path === "diy"
            ? shouldSkipCodeEntry(me)
              ? "You are already signed in and this Luna is linked. Continue to name it or finish setup."
              : cardCheckedThisLuna && (!addMode || resumeDevice)
                ? "You are signed in and already paid the $1 card check. Continue to pair this Luna."
                : "You are already signed in. Next we verify your card for this Luna with a $1 check, then pair this Luna."
            : shouldSkipCodeEntry(me)
              ? "You are already signed in and this Luna is linked. Continue to name it or finish setup."
              : "You are already signed in. Continue to pair this Luna."}
        </p>
        {resumeEntry ? (
          <p className="text-muted-foreground text-sm leading-relaxed mb-2 text-pretty">
            Continue setting up {resumeEntry.name || resumeEntry.hostname}.
          </p>
        ) : isAddFresh ? (
          <p className="text-muted-foreground text-sm leading-relaxed mb-2 text-pretty">
            Set up another Luna on this account.
          </p>
        ) : null}
        <p className="font-mono text-sm text-card-foreground mb-8 break-all">{me?.email}</p>
        <Button
          size="lg"
          className="w-full"
          loading={loading}
          onClick={async () => {
            setError("");
            setLoading(true);
            try {
              await continueAfterVerification(me);
            } catch (err) {
              setError(err.message || "Could not continue. Try again.");
            } finally {
              setLoading(false);
            }
          }}
        >
          Continue <ArrowRight className="w-4 h-4" />
        </Button>
      </StepShell>
    );
  };

  const renderVerify = () => {
    const displayEmail = me?.email || email;
    return (
      <StepShell icon={MailOpen} title="Check your inbox">
        <p className="text-muted-foreground text-sm leading-relaxed mb-8 text-pretty">
          Open the email we sent to <span className="font-mono text-card-foreground">{displayEmail}</span> and
          select <span className="font-mono text-card-foreground">Verify my email</span>, checking spam if you do not
          see it. This page continues by itself.
        </p>
        <div className="space-y-5">
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            Waiting for verification…
          </div>
          <Button
            size="lg"
            className="w-full"
            loading={checkingVerification}
            onClick={async () => {
              setCheckingVerification(true);
              setError("");
              try {
                const status = await api("/api/v1/account/verification-status");
                if (!status.email_verified) {
                  setError("We do not see the verification yet. Open the link in the email, then try again.");
                  return;
                }
                await advancePastVerify();
              } catch (err) {
                setError(err.message || "Could not check your verification. Try again in a moment.");
              } finally {
                setCheckingVerification(false);
              }
            }}
          >
            Check again
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            {resendState === "sent" ? (
              "Verification email sent. Check your inbox and spam folder."
            ) : (
              <>
                Did not get it?{" "}
                <button
                  type="button"
                  disabled={cooldown > 0 || resendState === "sending"}
                  className="underline underline-offset-2 hover:text-card-foreground motion-safe:transition-colors disabled:opacity-60 disabled:pointer-events-none"
                  onClick={async () => {
                    setResendState("sending");
                    setError("");
                    try {
                      const res = await api("/api/v1/account/resend-verification", {
                        method: "POST",
                        body: JSON.stringify({ source: "onboarding" }),
                      });
                      if (res?.email_verified || res?.already_verified) {
                        await advancePastVerify();
                        return;
                      }
                      setResendState("sent");
                      setCooldown(60);
                    } catch (err) {
                      // Older backends returned 400 "already verified" — still advance.
                      if (/already verified/i.test(err.message || "")) {
                        try {
                          await advancePastVerify();
                          return;
                        } catch (advanceErr) {
                          setError(advanceErr.message || "Could not continue. Try again.");
                          setResendState("idle");
                          return;
                        }
                      }
                      setError(err.message || "Could not resend the email. Try again.");
                      setResendState("idle");
                    }
                  }}
                >
                  {resendState === "sending"
                    ? "Sending…"
                    : cooldown > 0
                      ? `Resend in ${cooldown}s`
                      : "Resend the email"}
                </button>
                .
              </>
            )}
          </p>
          <p className="text-center text-sm text-muted-foreground">
            Want to change your email?{" "}
            <button
              type="button"
              className="underline underline-offset-2 hover:text-card-foreground motion-safe:transition-colors"
              onClick={() => {
                setError("");
                if (!email && displayEmail) setEmail(displayEmail);
                goTo("account", "left");
              }}
            >
              Go back
            </button>
          </p>
        </div>
      </StepShell>
    );
  };

  const renderPairing = () => {
    const waiting = pairingPhase === "waiting" || pairingPhase === "bound";
    const diyGenerated = path === "diy" && Boolean(deviceToken);
    const detailsValid = isValidDeviceToken(deviceToken);
    return (
      <StepShell icon={Key} title="Pair this Luna">
        <p className="text-muted-foreground text-sm leading-relaxed mb-5 text-pretty">
          {path === "diy"
            ? diyGenerated
              ? <>Copy this device token now, then enter it on Luna in <PathTrail steps={["Settings", "About", "Advanced", "Device token"]} /> and select Pair Luna here. Staff can show it again if you lose it.</>
              : "Enter the device token you saved for this Luna."
            : isAddFresh
              ? "Enter the device token from the card in this new Luna's box. Plug Luna into power and your router or modem with the included Ethernet cable, then enter the token here."
              : "Enter the device token from the card in Luna's box. Plug Luna into power and your router or modem with the included Ethernet cable, then enter the token here."}
        </p>
        <form
          className="space-y-5 text-left"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!detailsValid || waiting) return;
            setError("");
            setTokenShake("");
            setPairingPhase("idle");
            setLoading(true);
            try {
              await startPairing();
            } catch (err) {
              setPairingPhase("error");
              const raw = err.message || "Luna Connect could not start pairing. Try again.";
              const message = raw.includes("device token is wrong")
                ? "Check that this device token is from the card for this Luna. If this Luna is already linked, sign in to the account that owns it or disconnect it from the Lunas page."
                : raw;
              setError(message);
              setTokenShake(message);
            } finally {
              setLoading(false);
            }
          }}
        >
          <ShakeTarget shake={tokenShake} loading={loading} className="space-y-5">
            <div>
              <label htmlFor="device-token" className="block font-mono text-xl text-card-foreground mb-3 leading-snug">
                Device token
              </label>
              <Input
                id="device-token"
                className="font-mono"
                value={deviceToken}
                onChange={(e) => {
                  setDeviceToken(e.target.value.toUpperCase());
                  setError("");
                  setTokenShake("");
                  if (pairingPhase === "error") setPairingPhase("idle");
                }}
                onBlur={() => {
                  if (isValidDeviceToken(deviceToken)) setDeviceToken(formatDeviceToken(deviceToken));
                }}
                placeholder="7K4M-2Q9X-R8N3-6T5W-1PZH"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                autoFocus
                disabled={waiting}
                readOnly={diyGenerated}
                aria-invalid={Boolean(tokenShake && !isValidDeviceToken(deviceToken))}
              />
              {!diyGenerated ? (
                <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
                  Use the 20 characters from the card, with dashes as shown. Letters I, L, and O are read as 1, 1, and 0.
                </p>
              ) : null}
              {diyGenerated ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => handleCopy("device-token", formatDeviceToken(deviceToken))}
                >
                  {copied === "device-token" ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                  {copied === "device-token" ? "Copied" : "Copy device token"}
                </Button>
              ) : null}
            </div>
          </ShakeTarget>
          {waiting ? (
            <div className="space-y-3">
              <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Waiting for Luna to finish pairing. Keep it plugged in and online.
              </div>
              <Button type="button" variant="outline" className="w-full" loading={loading} onClick={cancelPairing}>
                Cancel pairing
              </Button>
            </div>
          ) : null}
          <Button
            type="submit"
            size="lg"
            className="w-full"
            loading={loading || waiting}
            disabled={!detailsValid || waiting}
          >
            {waiting ? "Waiting for Luna" : "Pair Luna"}
            {!waiting ? <ArrowRight className="w-4 h-4" /> : null}
          </Button>
        </form>
      </StepShell>
    );
  };

  const renderDomain = () => {
    const trimmedName = name.trim().toLowerCase();
    const nameValid =
      trimmedName.length >= 3 &&
      trimmedName.length <= 32 &&
      /^[a-z0-9-]+$/.test(trimmedName) &&
      !trimmedName.startsWith("-") &&
      !trimmedName.endsWith("-");
    return (
    <StepShell icon={Globe} title="Name this Luna">
      <p className={cn("text-muted-foreground text-sm leading-relaxed text-pretty", pairingPhase === "bound" ? "mb-4" : "mb-8")}>
        This name becomes the address that opens Luna from anywhere. Use 3 to 32 letters, numbers, or dashes.
      </p>
      {pairingPhase === "bound" ? (
        <p className="text-muted-foreground text-sm leading-relaxed mb-8 text-pretty">
          This Luna is linked. To pair a different Luna, finish setup or open the Lunas page.
        </p>
      ) : null}
      <form
        className="space-y-5 text-left"
        onSubmit={async (e) => {
          e.preventDefault();
          setError("");
          setNameShake("");
          setLoading(true);
          try {
            const id = deviceId || resumeDevice;
            if (!id) {
              setError("We could not find a paired Luna yet. Go back and enter the device token again.");
              goTo(path === "diy" ? "diy-code" : "code", "left");
              return;
            }
            const created = await api(`/api/v1/devices/${id}/domain`, {
              method: "POST",
              body: JSON.stringify({ subdomain: trimmedName }),
            });
            if (created.entry_id) setEntryId(created.entry_id);
            if (created.device_id) setDeviceId(created.device_id);
            setHostname(created.hostname);
            goTo("backup");
          } catch (err) {
            const message = (err.message || "").includes("already in use")
              ? "That name is already used for another Luna's address. Pick another name."
              : err.message;
            setError(message);
            setNameShake(message);
          } finally {
            setLoading(false);
          }
        }}
      >
        <ShakeTarget shake={nameShake} loading={loading}>
          <div>
            <label htmlFor="name" className="block font-mono text-xl text-card-foreground mb-3 leading-snug">
              Name
            </label>
            <Input
              id="name"
              className="font-mono"
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
              placeholder="kitchen"
              maxLength={32}
              autoFocus
            />
            <p className="text-sm font-mono text-foreground">
              {name.trim() ? `${name.trim().toLowerCase()}.${PUBLIC_ZONE}` : `kitchen.${PUBLIC_ZONE}`}
            </p>
          </div>
        </ShakeTarget>
        <p className="text-xs text-muted-foreground leading-relaxed">
          We save this address here, and Luna uses it when it is online.
        </p>
        <Button type="submit" size="lg" className="w-full" loading={loading} disabled={!nameValid}>
          Use this name <ArrowRight className="w-4 h-4" />
        </Button>
      </form>
    </StepShell>
    );
  };

  const renderBackup = () => (
    <StepShell icon={HardDrive} title="Optional cloud backup">
      {cancelledPayment ? (
        <p className="text-sm text-error leading-relaxed mb-6 text-pretty" role="alert">
          That payment was not finished. Try again, or use a different card on Stripe&apos;s payment page.
        </p>
      ) : null}
      <p className="text-sm text-foreground leading-relaxed mb-6 text-pretty">
        Add a card to back up the files on Luna to the cloud.
      </p>
      <BackupPricingTable className="mb-6" />
      <CheckoutButton
        kind="backup"
        returnTo={path === "diy" ? "diyonboarding" : "onboarding"}
        entryId={entryId || undefined}
        context={{ add: addMode, resumeDevice: resumeDevice || undefined, deviceId: deviceId || undefined }}
        loading={loading || checkout.status === "checking"}
        onDone={async (_kind, extra) => {
          if (extra?.entry_id) setEntryId(extra.entry_id);
          if (extra?.device_id) setDeviceId(extra.device_id);
          await goToFinish();
        }}
        onError={(err) => setError(err.message)}
      >
        Turn on cloud backup
      </CheckoutButton>
      <p className="text-sm text-foreground leading-relaxed mt-3">
        You add the card on Stripe&apos;s payment page, then come back here.
      </p>
      {checkout.status === "checking" && (
        <p className="text-sm text-foreground mt-3" role="status">Checking your payment with Stripe…</p>
      )}
      {checkout.error && <p className="text-sm text-error mt-3">{checkout.error}</p>}
      <Button
        variant="outline"
        size="lg"
        className="w-full mt-6"
        onClick={async () => {
          setError("");
          try {
            const knownDevice = deviceId || resumeDevice;
            await api("/api/v1/onboarding/backups", {
              method: "POST",
              body: JSON.stringify(knownDevice ? { enable: false, device_id: knownDevice } : { enable: false }),
            });
          } catch {
            /* still allow finishing */
          }
          await goToFinish();
        }}
      >
        Skip for now
      </Button>
    </StepShell>
  );

  const renderPlugIn = () => {
    // State 1: Luna is offline
    if (!activeReadiness.online) {
      return (
        <StepShell icon={Plug} title="Plug in Luna">
          <p className="text-sm text-foreground leading-relaxed mb-6 text-pretty text-left">
            Plug Luna into power and your router or modem with {path === "diy" ? "an" : "the included"}{" "}
            <TermHint content="Ethernet is wired internet. Luna needs this cable to reach Luna Connect and your public address.">
              Ethernet
            </TermHint>{" "}
            cable. We will continue once Luna is online.
          </p>
          <div className="grid grid-cols-2 gap-3 mb-6">
            <div className="rounded-large-element bg-muted border border-border p-4 text-center text-primary">
              <Plug className="mx-auto h-10 w-10 text-foreground" aria-hidden="true" strokeWidth={1.5} />
              <p className="mt-3 text-xs font-mono text-foreground">Power</p>
            </div>
            <div className="rounded-large-element bg-muted border border-border p-4 text-center text-primary">
              <EthernetPort className="mx-auto h-10 w-10 text-foreground" aria-hidden="true" strokeWidth={1.5} />
              <p className="mt-3 text-xs font-mono text-foreground">Ethernet port</p>
            </div>
          </div>
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            <span>Waiting…</span>
          </div>
          <p className="text-sm text-muted-foreground leading-relaxed mt-4 text-left">
            Luna is still offline. Check that Luna has power and an Ethernet cable to your router or modem, then
            leave this page open or finish later from the Lunas page.
          </p>
          <Button variant="outline" className="w-full mt-6" asChild>
            <Link to="/">Finish later</Link>
          </Button>
        </StepShell>
      );
    }

    // State 2: Luna is online, domain provisioning in progress
    if (!activeReadiness.has_tunnel || !activeReadiness.domain_ready) {
      const chosenDomain =
        name || (hostname ? hostname.split(".")[0] : "") || "kitchen";
      return (
        <StepShell icon={Globe} title="Setting up your address..." className="max-w-lg">
          <p className="text-sm text-foreground leading-relaxed mb-6 text-pretty text-left">
            We are setting up the address for this Luna. This can take up to 10 minutes, and this page will continue
            by itself.
          </p>
          <ProvisioningDomainAnimation domain={chosenDomain} />
          <Button variant="outline" className="w-full mt-8" asChild>
            <Link to="/">Finish later</Link>
          </Button>
        </StepShell>
      );
    }

    // State 3: Domain provisioned, connecting securely to Luna
    return (
      <StepShell icon={Radio} title="Finishing up..." className="max-w-lg">
        <p className="text-sm text-foreground leading-relaxed mb-6 text-pretty text-left">
          Luna is connecting to its new address. This usually takes a moment.
        </p>
        <FinishingTransferAnimation />
        <Button variant="outline" className="w-full mt-8" asChild>
          <Link to="/">Finish later</Link>
        </Button>
      </StepShell>
    );
  };

  const renderDone = () => {
    const built = buildLunaSetupLink(hostname, deviceToken);
    const setupDisplay = built.display;
    const setupHref = built.href;
    const hasSetupLink = Boolean(setupHref);
    return (
      <StepShell icon={Check} title="You're connected">
        <div className="space-y-6 text-left">
          <p className="text-sm text-foreground leading-relaxed text-pretty">
            Luna is linked to your account, and you can open it from anywhere.
          </p>
          {hasSetupLink ? (
          <div>
            <p className="text-sm text-foreground mb-2">
              Open this link to create your Admin account on Luna and finish setup there.
            </p>
            <div className="rounded-large-element bg-muted border border-border p-4 flex items-center gap-3">
              <a
                href={setupHref}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-sm break-all flex-1 min-w-0 text-foreground underline hover:no-underline motion-safe:transition-colors"
              >
                {setupDisplay}
              </a>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => handleCopy("host", setupHref)}
                aria-label="Copy setup link"
              >
                {copied === "host" ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              </Button>
            </div>
            {deviceToken ? (
              <p className="text-xs text-muted-foreground mt-2">
                This link includes your device token, so share it only with someone you trust to set up Luna.
              </p>
            ) : null}
          </div>
          ) : null}
          <Button
            size="lg"
            className="w-full"
            onClick={() => {
              clearProgress(entryId || deviceId || resumeDevice);
              navigate("/");
            }}
          >
            Done
          </Button>
        </div>
      </StepShell>
    );
  };

  let body = null;
  if (step === "welcome" && path === "official") body = renderWelcome();
  else if (step === "account" && !isAuthenticated) body = renderAccount();
  else if (step === "account" && isAuthenticated) body = renderSignedInAccount();
  else if (step === "verify") body = renderVerify();
  else if (step === "card") {
    body = (
      <StepShell icon={User} title="Verify your card">
        {cancelledPayment ? (
          <p className="text-sm text-error mb-6 leading-relaxed" role="alert">
            That payment was not finished. Try again, or use a different card on Stripe&apos;s payment page.
          </p>
        ) : null}
        <p className="text-sm text-foreground mb-6 leading-relaxed">
          We charge $1 once, plus any sales tax or VAT, to confirm your card works. That $1 becomes credit for this
          Luna&apos;s cloud backup.
        </p>
        <CheckoutButton
          kind="card_check"
          returnTo="diyonboarding"
          entryId={entryId || undefined}
          context={{ add: addMode, resumeDevice: resumeDevice || undefined, deviceId: deviceId || undefined }}
          loading={loading || checkout.status === "checking"}
          onDone={async (_kind, extra) => {
            setError("");
            setLoading(true);
            try {
              await finishDiyVerify(extra);
            } catch (err) {
              setError(err.message);
            } finally {
              setLoading(false);
            }
          }}
          onError={(err) => setError(err.message)}
        >
          Pay $1 plus tax on Stripe
        </CheckoutButton>
        <p className="text-sm text-foreground leading-relaxed mt-3">
          Stripe&apos;s payment page opens, then brings you back here. Your card statement shows the charge as LINK.COM.
        </p>
        {checkout.status === "checking" && (
          <p className="text-sm text-foreground mt-3" role="status">Checking your payment with Stripe…</p>
        )}
        {checkout.error && <p className="text-sm text-error mt-3">{checkout.error}</p>}
      </StepShell>
    );
  } else if (step === "diy-code" || step === "code" || step === "bind") body = renderPairing();
  else if (step === "domain") body = renderDomain();
  else if (step === "backup") body = renderBackup();
  else if (step === "plug-in") body = renderPlugIn();
  else if (step === "done") body = renderDone();
  else if (path === "diy") body = isAuthenticated ? renderSignedInAccount() : renderAccount();
  else body = renderWelcome();

  const resumeHasAddress = Boolean(
    resumeDevice && (me?.lunas || []).some((item) => item?.device_id === resumeDevice && item?.hostname),
  );
  const showBack = !(
    backPastLink ||
    (step === "backup" && resumeHasAddress) ||
    (path === "official" && step === "welcome") ||
    step === "done" ||
    step === "plug-in" ||
    (path === "diy" && step === "account" && authSubStep === 0 && !isAuthenticated)
  );

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <button
        type="button"
        onClick={toggle}
        className="absolute top-4 right-4 rounded-pill p-2 text-muted-foreground hover:bg-accent transition-colors"
        aria-label="Toggle dark mode"
      >
        <Sun className="h-5 w-5 dark:hidden" />
        <Moon className="h-5 w-5 hidden dark:block" />
      </button>
      <ProgressBar stepId={step} path={path} />
      <div className="flex-1 flex items-start sm:items-center justify-center px-4 pb-8">
        <div
          ref={outerRef}
          className="w-full max-w-xl rounded-large-element border border-border bg-card text-card-foreground shadow-[0_32px_80px_rgba(0,0,0,0.12)] overflow-hidden transition-[height] ease-[cubic-bezier(0.05,0.7,0.1,1)]"
          style={{ transitionDuration: "300ms" }}
        >
          <div ref={innerRef} className="px-6 sm:px-12 py-12">
            <ErrorBanner error={error} />
            <div
              key={step}
              className={cn(direction === "left" ? "slide-in-from-left-pop" : "slide-in-from-right-pop")}
              style={{ animationDuration: "300ms", animationFillMode: "both" }}
            >
              {authReady ? (
                body
              ) : (
                <StepShell icon={User} title="Setting up Luna Connect">
                  <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    <span>Checking your sign-in…</span>
                  </div>
                </StepShell>
              )}
            </div>
          </div>
        </div>
      </div>
      {showBack && (
        <div className="px-4 pb-8 flex justify-center">
          <Button variant="outline" onClick={handleBack}>
            <ChevronLeft className="w-4 h-4 mr-1" /> Back
          </Button>
        </div>
      )}
      {import.meta.env.DEV && (
        <div
          className="fixed bottom-3 left-1/2 -translate-x-1/2 z-50 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-muted border border-border text-xs font-mono shadow-lg text-foreground"
          role="region"
          aria-label="Dev state switcher"
        >
          <span className="text-muted-foreground mr-1">Preview:</span>
          <button
            type="button"
            className={cn(
              "px-2 py-0.5 rounded-full transition-colors",
              step === "plug-in" && !activeReadiness.online
                ? "bg-foreground text-background font-medium"
                : "hover:bg-accent text-foreground",
            )}
            onClick={() => {
              goTo("plug-in");
              setDevReadinessOverride({ online: false, has_tunnel: false, domain_ready: false, reachable: false, ready: false });
            }}
          >
            1. Offline
          </button>
          <button
            type="button"
            className={cn(
              "px-2 py-0.5 rounded-full transition-colors",
              step === "plug-in" && activeReadiness.online && (!activeReadiness.has_tunnel || !activeReadiness.domain_ready)
                ? "bg-foreground text-background font-medium"
                : "hover:bg-accent text-foreground",
            )}
            onClick={() => {
              goTo("plug-in");
              setDevReadinessOverride({ online: true, has_tunnel: true, domain_ready: false, reachable: false, ready: false });
            }}
          >
            2. Provisioning
          </button>
          <button
            type="button"
            className={cn(
              "px-2 py-0.5 rounded-full transition-colors",
              step === "plug-in" && activeReadiness.online && activeReadiness.has_tunnel && activeReadiness.domain_ready && !activeReadiness.reachable
                ? "bg-foreground text-background font-medium"
                : "hover:bg-accent text-foreground",
            )}
            onClick={() => {
              goTo("plug-in");
              setDevReadinessOverride({ online: true, has_tunnel: true, domain_ready: true, reachable: false, ready: false });
            }}
          >
            3. Finishing
          </button>
          <button
            type="button"
            className={cn(
              "px-2 py-0.5 rounded-full transition-colors",
              step === "done"
                ? "bg-foreground text-background font-medium"
                : "hover:bg-accent text-foreground",
            )}
            onClick={() => {
              setDevReadinessOverride({ online: true, has_tunnel: true, domain_ready: true, reachable: true, ready: true });
              goTo("done");
            }}
          >
            4. Done
          </button>
          {devReadinessOverride !== null && (
            <button
              type="button"
              className="ml-1 text-muted-foreground hover:text-foreground underline text-[11px]"
              onClick={() => setDevReadinessOverride(null)}
            >
              Live
            </button>
          )}
        </div>
      )}
    </div>
  );
}
