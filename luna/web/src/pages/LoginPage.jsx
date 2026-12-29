import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { login as loginQuips } from "../lib/greetings.jsx";
import { perfCancel, perfStart } from "../lib/perf.js";
import { prefetchDashboard } from "../lib/dashboardData.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import StepTransition from "@libreloom/ui/components/common/StepTransition.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FormInput from "../components/common/forms/FormInput";
import usePageTitle from "../hooks/usePageTitle.js";
import { LogIn } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const LOGIN_STEPS = ["form"];

// One "signed out" toast per ended session. Lives outside the component so a
// remount (or a dev double-render) of the sign-in form can't announce it twice.
let sessionToastShown = false;

function getLoginQuip() {
  const hoursSinceEpoch = Math.floor(Date.now() / 43200000);
  return loginQuips[hoursSinceEpoch % loginQuips.length];
}

function renderLoginError(status) {
  if (status === 401) {
    return (
      <p>
        That username or password is wrong. Try again.
      </p>
    );
  } else if (status === 429) {
    return (
      <p>
        Too many sign-in tries. Wait a few minutes, then try again.
      </p>
    );
  } else if (status === 502 || status === 503 || status === 504) {
    return (
      <p>
        Luna is not answering. If Luna just turned on or updated, wait a
        minute and try again.
      </p>
    );
  } else if (status === "NetworkError") {
    return (
      <p>
        This device cannot reach Luna. Check its connection, or wait a
        minute if Luna just turned on.
      </p>
    );
  }
  return (
    <p>
      Luna could not sign you in. Try again, and if it keeps failing, turn
      Luna off and on again.
    </p>
  );
}

export default function LoginPage() {
  usePageTitle("Sign in");
  const { addToast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorStatus, setErrorStatus] = useState(null);
  const [shownErrorStatus, setShownErrorStatus] = useState(null);
  const [fieldErrors, setFieldErrors] = useState(/** @type {{ username?: string, password?: string }} */ ({}));

  const errorOpen = errorStatus !== null;
  const { present: errorPresent, state: errorState } = usePresence(errorOpen, { exit: M3_TIME.resize });
  if (errorStatus !== null && errorStatus !== shownErrorStatus) {
    setShownErrorStatus(errorStatus);
  }

  const { login, hasAdmin, loading: authLoading, sessionEnded } = useAuth();
  const loginQuip = useMemo(() => getLoginQuip(), []);

  useEffect(() => {
    if (!authLoading && hasAdmin === false) {
      navigate("/setup", { replace: true });
    }
  }, [authLoading, hasAdmin, navigate]);

  // Landed here because the session ended mid-use (password changed,
  // signed out elsewhere) — say so instead of a silent bounce.
  useEffect(() => {
    if (!sessionEnded) {
      sessionToastShown = false;
      return;
    }
    if (sessionToastShown) return;
    sessionToastShown = true;
    addToast({ type: "info", message: "You were signed out. Sign in again to keep going." });
  }, [sessionEnded, addToast]);

  // Where to send the user after a successful login — the page they were
  // trying to reach, or home.
  const returnTo = location.state?.from?.pathname || "/";
  // RequireAuth renders this page in place of the page you were on, so the URL
  // never moves to /login. Signing in then just swaps your page back in; only
  // the real /login route needs to navigate anywhere.
  const inPlace = location.pathname !== "/login";

  async function handleSubmit(e) {
    e.preventDefault();
    if (loading) return;
    /** @type {{ username?: string, password?: string }} */
    const missing = {};
    if (!username.trim()) missing.username = "Enter your username.";
    if (!password) missing.password = "Enter your password.";
    if (missing.username || missing.password) {
      setErrorStatus(null);
      // FormInput shakes a field again on a repeat click while its error stays.
      setFieldErrors(missing);
      return;
    }
    setFieldErrors({});
    // Drop the last failure so a retry that works doesn't look like it failed.
    setErrorStatus(null);
    setLoading(true);
    // W3 (luna/perf): ends when the Dashboard is usable.
    perfStart("W3", { fromInput: true });
    try {
      const me = await login(username.trim(), password);
      // Headed for the Dashboard: ask for its data now, while its page renders.
      if ((inPlace ? location.pathname : returnTo) === "/") prefetchDashboard(queryClient, me);
      if (!inPlace) navigate(returnTo, { replace: true });
    } catch (err) {
      perfCancel("W3");
      setErrorStatus(err.status || "NetworkError");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main
      data-slot="login-page"
      className="fixed inset-0 grid place-items-center surface-primary px-4"
      id="main-content"
      tabIndex={-1}
    >
      <a href="#main-content" className="skip-link">Skip to main content</a>
      <div className="w-full max-w-lg rounded-large-element">
        <Card surface="secondary" padding={false} noHeightAnim={false}>
          <div className="p-8">
            <span className="text-primary font-mono text-2xl block text-center">
              Luna
            </span>
            <div className="bg-accent p-px rounded-pill mt-6 mb-4"></div>
            <StepTransition step="form" order={LOGIN_STEPS}>
              <span className="text-primary font-mono text-xl font-normal block text-center">
                Sign in to continue.
              </span>
              <p className="text-primary text-sm text-center mt-2">{loginQuip}</p>
              <form
                noValidate
                onSubmit={handleSubmit}
                aria-busy={loading}
                className="flex flex-col mt-6"
              >
                <div className="rounded-large-element p-4 surface-primary flex flex-col">
                <FormInput
                  label="Username"
                  name="username"
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    setFieldErrors((f) => (f.username ? { ...f, username: undefined } : f));
                  }}
                  placeholder="e.g. admin"
                  autoComplete="username"
                  surface="primary"
                  error={fieldErrors.username}
                />
                <FormInput
                  label="Password"
                  name="password"
                  type="password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setFieldErrors((f) => (f.password ? { ...f, password: undefined } : f));
                  }}
                  placeholder="e.g. hunter2"
                  autoComplete="current-password"
                  surface="primary"
                  error={fieldErrors.password}
                  shake={errorStatus}
                  loading={loading}
                />
                <Button
                  type="submit"
                  variant="secondary"
                  surface="primary"
                  fullWidth
                  loading={loading}
                  className="mt-6"
                >
                  <LogIn size={ICON_SIZE.sm} aria-hidden="true" />
                  Sign in
                </Button>
                {errorPresent && (
                  <div
                    className="m-expand text-secondary"
                    data-open={errorState === "open" ? "true" : "false"}
                    aria-hidden={!errorOpen || undefined}
                    inert={!errorOpen || undefined}
                    role="alert"
                    aria-live="assertive"
                    id="login-error"
                  >
                    <div className="pt-4">
                      {renderLoginError(errorStatus ?? shownErrorStatus)}
                    </div>
                  </div>
                )}
                <p className="mt-5 text-center text-sm">
                  Forgot your password? <Link className="underline decoration-accent underline-offset-4" to="/recover">Create a USB recovery file</Link> to use at startup.
                </p>
                </div>
              </form>
            </StepTransition>
          </div>
        </Card>
      </div>
    </main>
  );
}
