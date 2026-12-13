import { useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { api } from "../api.js";
import { useAuth } from "../context/AuthContext.jsx";
import { useTheme } from "../context/ThemeContext.jsx";
import { Button } from "./ui/button.jsx";
import { Separator } from "./ui/separator.jsx";
import { InlineError } from "./ui/inline-error.jsx";
import { HardDrive, Cloud, LogOut, Sun, Moon } from "lucide-react";

const navItems = [
  { to: "/", label: "Lunas", icon: HardDrive },
  { to: "/backups", label: "Cloud backups", icon: Cloud },
];

export function Layout({ children }) {
  const { logout, me } = useAuth();
  const { theme, toggle } = useTheme();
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

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <aside className="fixed inset-y-0 left-0 z-20 flex w-64 flex-col border-r border-border bg-card">
        <div className="flex h-16 items-center gap-2.5 px-6">
          <img src={brandSrc} alt="" className="size-8 shrink-0" width={32} height={32} />
          <span className="flex h-8 items-center font-mono text-lg leading-none">Luna Connect</span>
        </div>
        <Separator />
        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === "/"}
              className={({ isActive }) =>
                `flex items-center gap-3 rounded-pill px-4 py-2.5 font-mono text-sm transition-colors ${
                  isActive
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                }`
              }
            >
              <item.icon className="h-4 w-4" />
              {item.label}
            </NavLink>
          ))}
        </nav>
        <Separator />
        <div className="p-3 space-y-2">
          {me && (
            <div className="px-4 py-2">
              <p className="font-mono text-xs text-muted-foreground">{me.email}</p>
            </div>
          )}
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={toggle}>
            <Sun className="h-4 w-4 dark:hidden" />
            <Moon className="h-4 w-4 hidden dark:block" />
            Toggle theme
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start text-muted-foreground"
            onClick={async () => {
              await logout();
              navigate("/login");
            }}
          >
            <LogOut className="h-4 w-4" />
            Sign out
          </Button>
          {confirmSignOutAll ? (
            <div className="rounded-large-element border border-border bg-muted px-3 py-3 space-y-2" data-testid="sign-out-everywhere-confirm">
              <p className="text-xs leading-relaxed">
                This signs you out everywhere you are signed in. You will need to sign in again on each phone and computer.
              </p>
              {signOutAllError && (
                <InlineError>{signOutAllError}</InlineError>
              )}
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
                  <LogOut className="h-4 w-4" />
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
              <LogOut className="h-4 w-4" />
              Sign out everywhere
            </Button>
          )}
        </div>
      </aside>
      <main className="flex-1 ml-64 p-8 animate-fade-in">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>
    </div>
  );
}
