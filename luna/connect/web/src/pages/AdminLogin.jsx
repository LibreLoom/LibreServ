import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAdminAuth } from "../context/AdminAuthContext.jsx";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { Input } from "../components/ui/input.jsx";
import { Label } from "../components/ui/label.jsx";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../components/ui/card.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";

export default function AdminLogin() {
  const { login, loading } = useAdminAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [needs2FA, setNeeds2FA] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // Ensure CSRF cookie exists before login POSTs.
    fetch("/api/v1/config", { credentials: "include" }).catch(() => {});
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    try {
      const res = await login(email, password, totpCode);
      if (res.requires_2fa) {
        setNeeds2FA(true);
        return;
      }
      navigate("/admin");
    } catch (err) {
      setError(err.message || "Could not sign in. Check your email, password, and authenticator code.");
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-background px-4 py-10 text-foreground">
      <ThemeToggle className="absolute right-4 top-4" />

      <Card className="w-full max-w-md animate-pop-in">
        <CardHeader className="text-center">
          <CardTitle className="font-mono text-3xl">Luna Connect Admin</CardTitle>
          <CardDescription>
            {needs2FA
              ? "Enter your authenticator code to continue."
              : "Sign in to create device tokens and manage Luna Connect."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            {!needs2FA ? (
              <>
                <div>
                  <Label htmlFor="email">Email</Label>
                  <Input
                    id="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="admin@example.com"
                    autoComplete="username"
                    autoFocus
                    required
                  />
                </div>
                <ShakeTarget shake={error} loading={loading}>
                  <div>
                    <Label htmlFor="password">Password</Label>
                    <Input
                      id="password"
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      autoComplete="current-password"
                      required
                    />
                  </div>
                </ShakeTarget>
              </>
            ) : null}
            {needs2FA ? (
              <ShakeTarget shake={error} loading={loading}>
                <div>
                  <Label htmlFor="totp">Authenticator code</Label>
                  <Input
                    id="totp"
                    type="text"
                    inputMode="numeric"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="000000"
                    autoComplete="one-time-code"
                    maxLength={6}
                    autoFocus
                    required
                  />
                </div>
              </ShakeTarget>
            ) : null}
            {error ? <InlineError>{error}</InlineError> : null}
            <Button type="submit" className="w-full" size="lg" loading={loading}>
              {needs2FA ? "Verify" : "Sign in"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
