import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useTheme } from "../context/ThemeContext.jsx";
import { AppShell } from "./AppShell.jsx";
import { ThemeToggle } from "./ThemeToggle.jsx";
import { Button } from "./ui/button.jsx";
import { InlineError } from "./ui/inline-error.jsx";
import { Archive, HardDrive, LogOut, Power } from "lucide-react";

const navItems = [
  { to: "/", label: "Lunas", icon: HardDrive, end: true },
  { to: "/backups", label: "Offsite backups", icon: Archive, end: false },
];

export function Layout({ children }) {
  const { logout, me } = useAuth();
  const { theme } = useTheme();
  const navigate = useNavigate();
  const [confirmSignOutAll, setConfirmSignOutAll] = useState(false);
  const [signingOutAll, setSigningOutAll] = useState(false);
  const [signOutAllError, setSignOutAllError] = useState("");
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = theme === "dark" || (theme === "system" && prefersDark);
  const brandSrc = isDark ? "/favicon-dark.svg" : "/favicon.svg";

  const footer = (
    <>
      {me ? (
        <div className="rounded-large-element border border-border bg-muted px-3 py-2">
          <p className="break-all font-mono text-xs text-muted-foreground">{me.email}</p>
        </div>
      ) : null}
      <ThemeToggle showLabel />
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-start text-muted-foreground"
        onClick={async () => {
          await logout();
          navigate("/login");
        }}
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
        Sign out
      </Button>
      {confirmSignOutAll ? (
        <div
          className="space-y-2 rounded-large-element border border-border bg-muted px-3 py-3"
          data-testid="sign-out-everywhere-confirm"
        >
          <p className="text-xs leading-relaxed">
            This signs you out everywhere you are signed in. You will need to sign in again on each phone and computer.
          </p>
          {signOutAllError ? <InlineError>{signOutAllError}</InlineError> : null}
          <div className="flex flex-col gap-1">
            <Button
              variant="destructive"
              size="sm"
              className="w-full justify-start"
              loading={signingOutAll}
              onClick={async () => {
                setSigningOutAll(true);
                setSignOutAllError("");
                try {
                  await api("/api/v1/account/logout-all", { method: "POST", body: "{}" });
                } catch (err) {
                  // Do not sign out locally either: claiming every device
                  // was signed out when other sessions remain would be
                  // false. Stay put and say it did not happen.
                  setSignOutAllError(err.message || "Could not sign out everywhere. Try again.");
                  setSigningOutAll(false);
                  return;
                }
                await logout();
                navigate("/login");
              }}
            >
              <Power className="h-4 w-4" aria-hidden="true" />
              Sign out everywhere
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start"
              disabled={signingOutAll}
              onClick={() => setConfirmSignOutAll(false)}
            >
              Keep signed in
            </Button>
          </div>
        </div>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start text-muted-foreground"
          onClick={() => setConfirmSignOutAll(true)}
        >
          <Power className="h-4 w-4" aria-hidden="true" />
          Sign out everywhere
        </Button>
      )}
    </>
  );

  return (
    <AppShell
      brandLabel="Luna Connect"
      brandSrc={brandSrc}
      navItems={navItems}
      footer={footer}
      maxWidth="max-w-5xl"
    >
      {children}
    </AppShell>
  );
}
