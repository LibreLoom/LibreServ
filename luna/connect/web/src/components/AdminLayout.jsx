import { useNavigate } from "react-router-dom";
import { useAdminAuth } from "../context/AdminAuthContext.jsx";
import { useTheme } from "../context/ThemeContext.jsx";
import { AppShell } from "./AppShell.jsx";
import { ThemeToggle } from "./ThemeToggle.jsx";
import { Button } from "./ui/button.jsx";
import {
  LayoutDashboard,
  KeyRound,
  Users,
  Shield,
  Cloud,
  LogOut,
} from "lucide-react";

const navItems = [
  { to: "/admin", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/admin/tokens", label: "Device tokens", icon: KeyRound, end: false },
  { to: "/admin/accounts", label: "Accounts", icon: Users, end: false },
  { to: "/admin/providers", label: "Connections", icon: Cloud, end: false },
  { to: "/admin/security", label: "Security", icon: Shield, end: false },
];

export function AdminLayout({ children }) {
  const { logout, account } = useAdminAuth();
  const { theme } = useTheme();
  const navigate = useNavigate();
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = theme === "dark" || (theme === "system" && prefersDark);
  const brandSrc = isDark ? "/favicon-dark.svg" : "/favicon.svg";

  const footer = (
    <>
      {account ? (
        <div className="rounded-large-element border border-border bg-muted px-3 py-2">
          <p className="break-all font-mono text-xs text-muted-foreground">{account.email || "Staff"}</p>
          {account.has_2fa ? <p className="font-mono text-xs text-muted-foreground">2FA enabled</p> : null}
        </div>
      ) : null}
      <ThemeToggle showLabel />
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-start text-muted-foreground"
        onClick={async () => {
          await logout();
          navigate("/admin/login");
        }}
      >
        <LogOut className="h-4 w-4" aria-hidden="true" />
        Sign out
      </Button>
    </>
  );

  return (
    <AppShell
      brandLabel="Admin"
      brandSrc={brandSrc}
      navItems={navItems}
      footer={footer}
      maxWidth="max-w-6xl"
      testId="admin-layout"
    >
      {children}
    </AppShell>
  );
}
