import { useEffect, useState } from "react";
import { AdminLayout } from "../components/AdminLayout.jsx";
import { Badge } from "../components/ui/badge.jsx";
import { Button } from "../components/ui/button.jsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.jsx";
import { Input } from "../components/ui/input.jsx";
import ConfirmDialog from "../components/ui/confirm-dialog.jsx";
import ShakeTarget from "../components/ui/shake-target.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { InlineNotice } from "../components/ui/inline-notice.jsx";
import { Label } from "../components/ui/label.jsx";
import { PageHeader } from "../components/ui/page-header.jsx";
import { adminApi, useAdminAuth } from "../context/AdminAuthContext.jsx";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../lib/passwordCheck.js";
import { KeyRound, Plus, Shield, Trash2, Users } from "lucide-react";

export default function AdminSecurityPage() {
  const { account, updateAccount } = useAdminAuth();
  const [secret, setSecret] = useState(null);
  const [verifyCode, setVerifyCode] = useState("");
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState(/** @type {"success" | "error"} */ ("success"));
  const [pwd, setPwd] = useState({ current: "", next: "", confirm: "" });
  const [pwdError, setPwdError] = useState("");
  const [pwdMismatch, setPwdMismatch] = useState("");
  const [pwdSuccess, setPwdSuccess] = useState("");
  const [admins, setAdmins] = useState([]);
  const [adminsError, setAdminsError] = useState("");
  const [adminFormError, setAdminFormError] = useState("");
  const [showAdminForm, setShowAdminForm] = useState(false);
  const [confirmAdmin, setConfirmAdmin] = useState(null);
  const [newAdmin, setNewAdmin] = useState({ email: "", password: "", name: "" });
  const [busy, setBusy] = useState("");
  // Asked when a new password is first entered (leaving the field), not after Update/Create.
  const pwdBreach = usePasswordBreachCheck(checkPasswordBreach);
  const adminBreach = usePasswordBreachCheck(checkPasswordBreach);
  const pwdBreachMessage = pwdBreach.breachMessageFor(pwd.next);
  const adminBreachMessage = adminBreach.breachMessageFor(newAdmin.password);

  const loadAdmins = () =>
    adminApi("/admin/admins")
      .then((data) => setAdmins(data.admins || []))
      .catch((err) => setAdminsError(err.message));

  useEffect(() => {
    loadAdmins();
  }, []);

  const setup2FA = async () => {
    setBusy("2fa-setup");
    setMessage("");
    try {
      const data = await adminApi("/admin/2fa/setup", { method: "POST", body: "{}" });
      setSecret(data);
    } catch (err) {
      setMessageTone("error");
      setMessage(err.message);
    } finally {
      setBusy("");
    }
  };

  const verify2FA = async () => {
    setBusy("2fa-verify");
    setMessage("");
    try {
      await adminApi("/admin/2fa/verify", {
        method: "POST",
        body: JSON.stringify({ code: verifyCode }),
      });
      setSecret(null);
      setVerifyCode("");
      setMessageTone("success");
      setMessage("Two-factor authentication is on.");
      updateAccount({ has_2fa: true });
    } catch (err) {
      setMessageTone("error");
      setMessage(err.message);
    } finally {
      setBusy("");
    }
  };

  const verifyShake =
    message && secret && !account?.has_2fa ? message : null;

  const changePassword = async () => {
    setPwdError("");
    setPwdMismatch("");
    setPwdSuccess("");
    if (pwd.next !== pwd.confirm) {
      setPwdMismatch("New passwords do not match.");
      return;
    }
    setBusy("password");
    if ((await pwdBreach.run(pwd.next)) === "breached") {
      setBusy("");
      return;
    }
    try {
      await adminApi("/admin/password", {
        method: "POST",
        body: JSON.stringify({ current_password: pwd.current, new_password: pwd.next }),
      });
      setPwdSuccess("Password updated.");
      setPwd({ current: "", next: "", confirm: "" });
    } catch (err) {
      setPwdError(err.message);
    } finally {
      setBusy("");
    }
  };

  const createAdmin = async () => {
    setBusy("create-admin");
    setAdminsError("");
    setAdminFormError("");
    if ((await adminBreach.run(newAdmin.password)) === "breached") {
      setBusy("");
      return;
    }
    try {
      await adminApi("/admin/admins", {
        method: "POST",
        body: JSON.stringify(newAdmin),
      });
      setNewAdmin({ email: "", password: "", name: "" });
      setShowAdminForm(false);
      await loadAdmins();
    } catch (err) {
      setAdminFormError(err.message);
    } finally {
      setBusy("");
    }
  };

  const requestDeactivate = (admin) => setConfirmAdmin(admin);

  const runDeactivate = async () => {
    if (!confirmAdmin) return;
    const id = confirmAdmin.id;
    setBusy(`del-${id}`);
    setAdminsError("");
    try {
      await adminApi(`/admin/admins/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadAdmins();
    } catch (err) {
      setAdminsError(err.message);
    } finally {
      setBusy("");
      setConfirmAdmin(null);
    }
  };

  return (
    <AdminLayout>
      <PageHeader title="Security" />

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-4 w-4" aria-hidden="true" /> Account
          </CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Email</dt>
              <dd className="font-mono">{account?.email || "Unknown"}</dd>
            </div>
            <div className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">Two-factor authentication</dt>
              <dd>
                {account?.has_2fa ? (
                  <Badge variant="success">Enabled</Badge>
                ) : (
                  <Badge variant="outline">Disabled</Badge>
                )}
              </dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" aria-hidden="true" /> Change password
          </CardTitle>
          <CardDescription>Use at least 12 characters with a letter and a number.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* A real form, so ShakeTarget shakes again when the same mistake is submitted twice. */}
          <form
            className="max-w-md space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy === "password") return;
              changePassword();
            }}
          >
            <div>
              <Label htmlFor="current-password">Current password</Label>
              <Input
                id="current-password"
                type="password"
                placeholder="Enter current password"
                autoComplete="current-password"
                value={pwd.current}
                onChange={(e) => setPwd({ ...pwd, current: e.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="new-password">New password</Label>
              <ShakeTarget shake={pwdMismatch || pwdBreachMessage}>
                <Input
                  id="new-password"
                  type="password"
                  placeholder="At least 12 characters"
                  autoComplete="new-password"
                  value={pwd.next}
                  onChange={(e) => setPwd({ ...pwd, next: e.target.value })}
                  onBlur={() => pwdBreach.run(pwd.next)}
                />
              </ShakeTarget>
              {pwdBreachMessage ? <InlineError className="mt-2">{pwdBreachMessage}</InlineError> : null}
            </div>
            <div>
              <Label htmlFor="confirm-password">Confirm new password</Label>
              <ShakeTarget shake={pwdMismatch}>
                <Input
                  id="confirm-password"
                  type="password"
                  placeholder="Re-enter the new password"
                  autoComplete="new-password"
                  value={pwd.confirm}
                  onChange={(e) => setPwd({ ...pwd, confirm: e.target.value })}
                />
              </ShakeTarget>
            </div>
            {pwdMismatch || pwdError ? <InlineError>{pwdMismatch || pwdError}</InlineError> : null}
            {pwdSuccess ? <InlineNotice tone="success">{pwdSuccess}</InlineNotice> : null}
            <Button type="submit" loading={busy === "password"}>
              Update password
            </Button>
          </form>
        </CardContent>
      </Card>

      {!account?.has_2fa ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>Enable two-factor authentication</CardTitle>
            <CardDescription>
              Add a code from an authenticator app when you sign in. Keep the secret private.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!secret ? (
              <Button loading={busy === "2fa-setup"} onClick={setup2FA}>
                Create authenticator secret
              </Button>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  Add this secret in your authenticator app, then enter the 6-digit code.
                </p>
                <p className="break-all rounded-large-element border border-border bg-muted px-4 py-3 font-mono text-sm">
                  {secret.secret}
                </p>
                <div className="max-w-xs">
                  <Label htmlFor="totp-verify">Authenticator code</Label>
                  <ShakeTarget shake={verifyShake}>
                    <Input
                      id="totp-verify"
                      value={verifyCode}
                      onChange={(e) => setVerifyCode(e.target.value)}
                      maxLength={6}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="000000"
                    />
                  </ShakeTarget>
                </div>
                <Button loading={busy === "2fa-verify"} onClick={verify2FA}>
                  Turn on 2FA
                </Button>
              </>
            )}
            {message && messageTone === "error" ? (
              <InlineError>{message}</InlineError>
            ) : message ? (
              <InlineNotice tone="success">{message}</InlineNotice>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {account?.has_2fa && message ? (
        messageTone === "error" ? (
          <InlineError className="mb-6">{message}</InlineError>
        ) : (
          <InlineNotice tone="success" className="mb-6">{message}</InlineNotice>
        )
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="h-4 w-4" aria-hidden="true" /> Admin accounts
          </CardTitle>
          <CardDescription>People who can create device tokens and manage this Luna Connect site.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {adminsError ? <InlineError>{adminsError}</InlineError> : null}
          <ul className="space-y-2">
            {admins.map((a) => (
              <li
                key={a.id}
                className="flex flex-col gap-2 rounded-large-element border border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="break-all font-mono text-sm">{a.email}</p>
                  <p className="text-xs text-muted-foreground">{a.name || "No name"}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {a.has_2fa ? <Badge variant="success">2FA</Badge> : <Badge variant="outline">No 2FA</Badge>}
                  {a.is_active ? (
                    <Badge variant="success">Active</Badge>
                  ) : (
                    <Badge variant="destructive">Disabled</Badge>
                  )}
                  {a.is_active && a.id !== account?.id ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={busy === `del-${a.id}`}
                      onClick={() => requestDeactivate(a)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      Deactivate
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>

          {!showAdminForm ? (
            <Button variant="secondary" onClick={() => setShowAdminForm(true)}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add admin
            </Button>
          ) : (
            <div className="max-w-md space-y-3 rounded-large-element border border-border bg-muted p-4">
              <div>
                <Label htmlFor="admin-name">Name</Label>
                <Input
                  id="admin-name"
                  placeholder="Their name"
                  value={newAdmin.name}
                  onChange={(e) => setNewAdmin({ ...newAdmin, name: e.target.value })}
                />
              </div>
              <div>
                <Label htmlFor="admin-email">Email</Label>
                <Input
                  id="admin-email"
                  type="email"
                  placeholder="admin@example.com"
                  autoComplete="email"
                  value={newAdmin.email}
                  onChange={(e) => setNewAdmin({ ...newAdmin, email: e.target.value })}
                />
              </div>
              <div>
                <Label htmlFor="admin-password">Password</Label>
                <Input
                  id="admin-password"
                  type="password"
                  autoComplete="new-password"
                  value={newAdmin.password}
                  onChange={(e) => setNewAdmin({ ...newAdmin, password: e.target.value })}
                  onBlur={() => adminBreach.run(newAdmin.password)}
                  placeholder="At least 12 characters"
                />
                {adminBreachMessage ? <InlineError className="mt-2">{adminBreachMessage}</InlineError> : null}
              </div>
              {adminFormError ? <InlineError>{adminFormError}</InlineError> : null}
              <div className="flex gap-2">
                <Button loading={busy === "create-admin"} onClick={createAdmin}>
                  Create
                </Button>
                <Button variant="outline" onClick={() => setShowAdminForm(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={Boolean(confirmAdmin)}
        title={`Deactivate ${confirmAdmin?.email || "admin"}`}
        description="They lose access to this site right away."
        confirmLabel="Deactivate"
        variant="danger"
        loading={Boolean(confirmAdmin && busy === `del-${confirmAdmin.id}`)}
        onCancel={() => setConfirmAdmin(null)}
        onConfirm={runDeactivate}
      />
    </AdminLayout>
  );
}
