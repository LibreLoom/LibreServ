import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext.jsx";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";

export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Fetch the Luna page's code while the person types, so signing in waits
  // only for the account, not for another download (C4 in luna/perf/budgets.json).
  useEffect(() => {
    import("./LunaPage.jsx").catch(() => {});
  }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await login(email, password);
      navigate("/");
    } catch (err) {
      setError(err.message || "Could not sign in. Check your email and password.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <ThemeToggle className="absolute right-4 top-4" />
      <Card className="w-full max-w-md animate-pop-in">
        <CardHeader className="text-center">
          <CardTitle className="text-3xl">Luna Connect</CardTitle>
          <CardDescription>
            Open your Luna from your phone or computer from anywhere. You can also keep a cloud backup of your files here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <Label htmlFor="email">Email</Label>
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
            <ShakeTarget shake={error} loading={loading}>
              <div>
                <Label htmlFor="password" error={error} shake={error} loading={loading}>
                  Password
                </Label>
                <Input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                />
              </div>
            </ShakeTarget>
            {error ? <InlineError>{error}</InlineError> : null}
            <Button type="submit" className="w-full" loading={loading}>Sign in</Button>
          </form>
          <p className="mt-4 text-center text-sm text-muted-foreground">
            <Link to="/reset-password" className="text-foreground underline-offset-4 hover:underline">
              Forgot your password?
            </Link>
          </p>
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
      </Card>
    </div>
  );
}
