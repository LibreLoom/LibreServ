import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Loader2, MailCheck, X } from "lucide-react";
import { api } from "../api.js";
import { useAuth } from "../context/AuthContext.jsx";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import { Card } from "../components/ui/card.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { notifyEmailVerifiedCrossTab } from "../lib/emailVerifiedSync.js";

/** The token is in the fragment so it never reaches server logs. Query tokens are still read for old links. */
function readToken(searchParams) {
  const fromQuery = searchParams.get("token");
  const hash = String(window.location.hash || "").replace(/^#/, "");
  const fromHash = new URLSearchParams(hash).get("token");
  return fromHash || fromQuery || "";
}

export default function VerifyEmail() {
  const navigate = useNavigate();
  const { markEmailVerified, refresh, ready = true } = useAuth();
  const [searchParams] = useSearchParams();
  // Read the token once: a successful confirmation clears the fragment, and a
  // later render must not decide the link is missing.
  const [token] = useState(() => readToken(searchParams));
  const posted = useRef(false);
  const from = searchParams.get("from") || "";
  const intent = searchParams.get("intent") || "";
  const fromOnboarding = from === "onboarding" || from === "diyonboarding";
  const [status, setStatus] = useState("verifying");
  const [purpose, setPurpose] = useState(intent === "step_up" ? "step_up" : "link");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!token) {
      setStatus("error");
      setError("No verification link found. Open the link from your email again.");
      return;
    }
    // The API call needs the CSRF cookie the auth request sets. On a fresh
    // browser (an emailed link opened in a new tab) the POST used to race that
    // GET and fail with "This page expired". Wait for the auth check first.
    if (!ready) return;
    // StrictMode runs effects twice in development; a one-time token must be
    // posted only once.
    if (posted.current) return;
    posted.current = true;
    api("/api/v1/account/verify-email", {
      method: "POST",
      body: JSON.stringify({ token }),
    })
      .then(async (result) => {
        if (result?.purpose === "step_up") {
          setPurpose("step_up");
          setStatus("success");
          // Keep the token out of the address bar once it has been used.
          window.history.replaceState(window.history.state, "", window.location.pathname);
          return;
        }
        if (result?.purpose === "verify_email") {
          markEmailVerified();
        }
        setPurpose(result?.purpose === "sign_in" ? "sign_in" : "verify_email");
        notifyEmailVerifiedCrossTab();
        try {
          await refresh?.();
        } catch {
          /* the server already accepted the link */
        }
        setStatus("success");
        window.history.replaceState(window.history.state, "", window.location.pathname);
      })
      .catch((err) => {
        setStatus("error");
        setError(err.message || "This link is invalid or has expired.");
      });
  }, [token, markEmailVerified, refresh, ready]);

  const stepUp = purpose === "step_up";
  const signIn = purpose === "sign_in";
  const verified = purpose === "verify_email";
  const continuePath = stepUp
    ? "/backups"
    : from === "diyonboarding"
      ? "/diyonboarding"
      : from === "onboarding"
        ? "/onboarding"
        : "/";
  const continueLabel = stepUp
    ? "Back to backups"
    : fromOnboarding
      ? "Back to setup"
      : "Continue to Luna Connect";

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10 text-foreground">
      <ThemeToggle className="absolute right-4 top-4" />
      <Card className="w-full max-w-md p-8 text-center">
        {status === "verifying" && (
          <div className="flex flex-col items-center gap-4" role="status">
            <Loader2 className="h-10 w-10 animate-spin text-muted-foreground" aria-hidden="true" />
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "Confirming this browser…" : "Checking your link…"}
            </h1>
            <p className="text-sm text-muted-foreground">Just a moment while we check the link.</p>
          </div>
        )}

        {status === "success" && (
          <div className="flex flex-col items-center gap-4 animate-fade-in-up">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-success/20">
              <MailCheck className="h-8 w-8 text-success" aria-hidden="true" />
            </div>
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "You're confirmed!" : signIn ? "You're signed in!" : "Email verified!"}
            </h1>
            {stepUp ? (
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                Go back to the page where you started; it updates on its own.
              </p>
            ) : fromOnboarding ? (
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                Go back to finish setting up Luna.
              </p>
            ) : signIn || verified ? (
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                You&apos;re signed in to Luna Connect.
              </p>
            ) : null}
            <Button
              size="lg"
              className="mt-2"
              onClick={() => navigate(continuePath, { replace: true })}
            >
              {continueLabel}
            </Button>
          </div>
        )}

        {status === "error" && (
          <div className="flex flex-col items-center gap-4">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-error/20">
              <X className="h-8 w-8 text-error" aria-hidden="true" />
            </div>
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "Confirmation failed" : "Verification failed"}
            </h1>
            <InlineError className="w-full max-w-sm text-left">{error}</InlineError>
            <div className="mt-2 flex flex-wrap justify-center gap-3">
              {stepUp ? (
                <Button variant="outline" onClick={() => navigate("/backups", { replace: true })}>
                  Back to backups
                </Button>
              ) : (
                <Button variant="outline" onClick={() => navigate("/onboarding", { replace: true })}>
                  Back to setup
                </Button>
              )}
              <Button onClick={() => navigate("/")}>Go to Luna Connect</Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
