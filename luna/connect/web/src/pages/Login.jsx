import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Mail, MailCheck } from "lucide-react";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { ProgressBar } from "../components/ui/progress.jsx";

const SIGN_IN_POLL_MS = 5000;

export default function Login() {
  const { login, refresh } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Fetch the Luna page's code while the person types, so signing in waits
  // only for the account, not for another download (C4 in luna/perf/budgets.json).
  useEffect(() => {
    import("./LunaPage.jsx").catch(() => {});
  }, []);

  // Opening the emailed link in another tab signs this browser in; pick it up
  // when the person returns here instead of making them reload.
  useEffect(() => {
    if (!sentTo) return undefined;
    let cancelled = false;
    const check = async () => {
      if (cancelled || document.visibilityState === "hidden") return;
      const account = await refresh();
      if (!cancelled && account) navigate("/", { replace: true });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    const timer = setInterval(check, SIGN_IN_POLL_MS);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sentTo, refresh, navigate]);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!email.trim() || loading) return;
    setError("");
    setLoading(true);
    try {
      const address = email.trim();
      await login(address);
      setSentTo(address);
    } catch (err) {
      setError(err.message || "Could not send the sign-in link. Check the email and try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <ThemeToggle className="absolute right-4 top-4" />
      <Card className="w-full max-w-md animate-pop-in">
        {sentTo ? (
          <>
            <CardHeader className="text-center">
              <CardTitle className="text-3xl">Check your inbox</CardTitle>
              <CardDescription>
                If an account exists for <InlinePill>{sentTo}</InlinePill>, a sign-in link is on its way.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-col items-center gap-3 text-center" role="status">
                <div className="flex h-14 w-14 items-center justify-center rounded-full bg-success/20">
                  <MailCheck className="h-7 w-7 text-success" aria-hidden="true" />
                </div>
                <p className="text-sm leading-relaxed">
                  Open the link in this browser to sign in.
                </p>
                <ProgressBar label="Waiting for the sign-in link" className="w-full" />
              </div>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => {
                  setSentTo("");
                  setError("");
                }}
              >
                Use a different email
              </Button>
              <p className="text-center text-sm text-muted-foreground">
                <Link to="/login" className="text-foreground underline-offset-4 hover:underline">
                  Back to sign in
                </Link>
              </p>
            </CardContent>
          </>
        ) : (
          <>
            <CardHeader className="text-center">
              <CardTitle className="text-3xl">Luna Connect</CardTitle>
              <CardDescription>
                Open your Luna from your phone or computer from anywhere. You can also keep an offsite backup of your files here.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit} className="space-y-4">
                <ShakeTarget shake={error} loading={loading}>
                  <div>
                    <Label htmlFor="email" error={error} shake={error} loading={loading}>
                      Email
                    </Label>
                    <Input
                      id="email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      autoComplete="email"
                      autoFocus
                    />
                  </div>
                </ShakeTarget>
                {error ? <InlineError>{error}</InlineError> : null}
                <Button type="submit" className="w-full" loading={loading} disabled={!email.trim()}>
                  <Mail className="h-4 w-4" aria-hidden="true" />
                  Email me a sign-in link
                </Button>
                <p className="text-center text-xs leading-relaxed text-muted-foreground">
                  No password needed. We email you a link that signs you in.
                </p>
              </form>
              <p className="mt-4 space-y-1 text-center text-sm text-muted-foreground">
                <span className="block">
                  New here?{" "}
                  <Link to="/onboarding" className="text-foreground underline-offset-4 hover:underline">
                    Set up Luna
                  </Link>
                </span>
                <span className="block">
                  Installing on your own computer?{" "}
                  <Link to="/diyonboarding" className="text-foreground underline-offset-4 hover:underline">
                    Set up a Luna I installed myself
                  </Link>
                </span>
              </p>
            </CardContent>
          </>
        )}
      </Card>
    </div>
  );
}
