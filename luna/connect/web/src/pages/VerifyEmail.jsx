import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Loader2, MailCheck, X } from "lucide-react";
import { api } from "../api.js";
import { useAuth } from "../context/AuthContext.jsx";
import { Button } from "../components/ui/button.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { notifyEmailVerifiedCrossTab } from "../lib/emailVerifiedSync.js";

/** The token is in the query for verification and in the fragment for step-up. */
function readToken(searchParams) {
  const fromQuery = searchParams.get("token");
  if (fromQuery) return fromQuery;
  const hash = String(window.location.hash || "").replace(/^#/, "");
  return new URLSearchParams(hash).get("token") || "";
}

export default function VerifyEmail() {
  const navigate = useNavigate();
  const { markEmailVerified, refresh, ready = true } = useAuth();
  const [searchParams] = useSearchParams();
  // Read the token once: a successful confirmation clears the fragment, and a
  // later render must not decide the link is missing.
  const [token] = useState(() => readToken(searchParams));
  const posted = useRef(false);
  const fromOnboarding = searchParams.get("from") === "onboarding";
  const fromHash = Boolean(new URLSearchParams(String(window.location.hash).replace(/^#/, "")).get("token"));
  const [status, setStatus] = useState("verifying");
  const [purpose, setPurpose] = useState(fromHash ? "step_up" : "verify_email");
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
        markEmailVerified();
        notifyEmailVerifiedCrossTab();
        try {
          await refresh?.();
        } catch {
          /* local mark is enough for onboarding to advance */
        }
        setStatus("success");
      })
      .catch((err) => {
        setStatus("error");
        setError(err.message || "This link is invalid or has expired.");
      });
  }, [token, markEmailVerified, refresh, ready]);

  const stepUp = purpose === "step_up";

  return (
    <div className="min-h-screen bg-background text-foreground flex items-center justify-center px-4">
      <div className="w-full max-w-md text-center">
        {status === "verifying" && (
          <div className="flex flex-col items-center gap-4" role="status">
            <Loader2 className="w-10 h-10 animate-spin text-muted-foreground" />
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "Confirming this browser…" : "Verifying your email…"}
            </h1>
            <p className="text-muted-foreground text-sm">Just a moment while we check the link.</p>
          </div>
        )}

        {status === "success" && (
          <div className="flex flex-col items-center gap-4 animate-fade-in-up">
            <div className="w-16 h-16 rounded-full bg-success/20 flex items-center justify-center">
              <MailCheck className="w-8 h-8 text-success" />
            </div>
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "You're confirmed!" : "Email verified!"}
            </h1>
            {stepUp ? (
              <p className="text-muted-foreground text-sm leading-relaxed max-w-sm">
                Go back to the page where you started; it updates on its own.
              </p>
            ) : fromOnboarding ? (
              <p className="text-muted-foreground text-sm leading-relaxed max-w-sm">
                Go back to finish setting up Luna.
              </p>
            ) : null}
            <Button
              size="lg"
              className="mt-2"
              onClick={() => navigate(stepUp ? "/backups" : fromOnboarding ? "/onboarding" : "/login", { replace: true })}
            >
              {stepUp ? "Back to backups" : fromOnboarding ? "Back to setup" : "Sign in to continue"}
            </Button>
          </div>
        )}

        {status === "error" && (
          <div className="flex flex-col items-center gap-4">
            <div className="w-16 h-16 rounded-full bg-error/20 flex items-center justify-center">
              <X className="w-8 h-8 text-error" />
            </div>
            <h1 className="font-mono text-2xl text-foreground">
              {stepUp ? "Confirmation failed" : "Verification failed"}
            </h1>
            <InlineError className="w-full max-w-sm text-left">{error}</InlineError>
            <div className="flex gap-3 mt-2">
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
      </div>
    </div>
  );
}
