import { useState } from "react";
import { Link } from "react-router-dom";
import { KeyRound, MailCheck } from "lucide-react";
import { api } from "../api.js";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { PASSWORD_POLICY_HELPER, meetsPasswordPolicy } from "../lib/passwordPolicy.js";

/** The reset token arrives in the URL fragment, as with email verification. */
function readToken() {
  const hash = String(window.location.hash || "").replace(/^#/, "");
  const fromHash = new URLSearchParams(hash).get("token");
  if (fromHash) return fromHash;
  return new URLSearchParams(window.location.search || "").get("token") || "";
}

function emailOk(email) {
  return /^\S+@\S+\.\S+$/.test(String(email || "").trim());
}

export default function ResetPasswordPage() {
  const [token] = useState(() => readToken());
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [done, setDone] = useState(false);

  async function requestReset(event) {
    event.preventDefault();
    if (!emailOk(email) || loading) return;
    setError("");
    setLoading(true);
    try {
      await api("/api/v1/account/password-reset/request", {
        method: "POST",
        body: JSON.stringify({ email: email.trim() }),
      });
      setSent(true);
    } catch (err) {
      setError(err.message || "Could not send the reset link. Check the email and try again.");
    } finally {
      setLoading(false);
    }
  }

  async function confirmReset(event) {
    event.preventDefault();
    if (loading) return;
    if (!meetsPasswordPolicy(password)) {
      setError(PASSWORD_POLICY_HELPER);
      return;
    }
    if (password !== confirmPassword) {
      setError("Those passwords do not match.");
      return;
    }
    setError("");
    setLoading(true);
    try {
      await api("/api/v1/account/password-reset/confirm", {
        method: "POST",
        body: JSON.stringify({ token, password }),
      });
      // The reset ended every sign-in, including this browser's. Drop the
      // spent token from the address bar, and send the person through a full
      // reload to sign-in below so no cached account routes them to the
      // dashboard with a dead session.
      window.history.replaceState({}, "", window.location.pathname);
      setDone(true);
    } catch (err) {
      setError(err.message || "This reset link is invalid or has expired. Request a new one.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <ThemeToggle className="absolute right-4 top-4" />
      <Card className="w-full max-w-md animate-pop-in">
        <CardHeader className="text-center">
          <CardTitle className="text-3xl">Reset your password</CardTitle>
          <CardDescription>
            {token
              ? "Choose a new password for this Luna Connect account."
              : "We email you a link to choose a new password."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {done ? (
            <div className="space-y-4 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-success/20">
                <MailCheck className="h-7 w-7 text-success" aria-hidden="true" />
              </div>
              <p className="text-sm leading-relaxed">
                Your password is changed, and you are signed out everywhere. Sign in with your new password.
              </p>
              <Button
                className="w-full"
                onClick={() => {
                  window.location.assign("/login");
                }}
              >
                Sign in
              </Button>
            </div>
          ) : token ? (
            <form onSubmit={confirmReset} className="space-y-4">
              <ShakeTarget shake={error} loading={loading}>
                <div>
                  <Label htmlFor="reset-new-password">New password</Label>
                  <Input
                    id="reset-new-password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="New password"
                    autoComplete="new-password"
                    autoFocus
                  />
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{PASSWORD_POLICY_HELPER}</p>
                </div>
                <div className="mt-4">
                  <Label htmlFor="reset-confirm-password">New password again</Label>
                  <Input
                    id="reset-confirm-password"
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="New password again"
                    autoComplete="new-password"
                  />
                </div>
              </ShakeTarget>
              {error ? <InlineError>{error}</InlineError> : null}
              <p className="text-xs leading-relaxed text-muted-foreground">
                This signs this account out everywhere.
              </p>
              <Button type="submit" className="w-full" loading={loading}>
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                Set new password
              </Button>
              <p className="text-center text-sm text-muted-foreground">
                <Link to="/login" className="text-foreground underline-offset-4 hover:underline">Back to sign in</Link>
              </p>
            </form>
          ) : sent ? (
            <div className="space-y-4 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-success/20">
                <MailCheck className="h-7 w-7 text-success" aria-hidden="true" />
              </div>
              <p className="text-sm leading-relaxed">
                If an account exists for that email, a reset link is on its way.
              </p>
              <Button asChild variant="outline" className="w-full">
                <Link to="/login">Back to sign in</Link>
              </Button>
            </div>
          ) : (
            <form onSubmit={requestReset} className="space-y-4">
              <div>
                <Label htmlFor="reset-email">Email</Label>
                <Input
                  id="reset-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  autoFocus
                />
              </div>
              {error ? <InlineError>{error}</InlineError> : null}
              <Button type="submit" className="w-full" loading={loading} disabled={!emailOk(email)}>
                Send reset link
              </Button>
              <p className="text-center text-sm text-muted-foreground">
                <Link to="/login" className="text-foreground underline-offset-4 hover:underline">Back to sign in</Link>
              </p>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
