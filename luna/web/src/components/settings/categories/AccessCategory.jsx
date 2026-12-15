import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useLocation } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Globe2, History, KeyRound, LogOut, Pencil, Plus, QrCode, Save, Shield, Smartphone, Trash2, User, UserRound, X } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import { ActionTooltipGroup, InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import PairingQrModal from "../PairingQrModal.jsx";
import FormInput from "../../common/forms/FormInput";
import { getJson, postJson, deleteJson, patchJson, apiErrorMessage } from "../../../lib/api";
import { meetsPasswordPolicy, passwordPolicyError } from "@libreloom/ui/lib/passwordPolicy.js";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import ShakeTarget from "@libreloom/ui/components/ui/ShakeTarget.jsx";
import { useAnimatedHeight } from "@libreloom/ui/hooks/useAnimatedHeight.jsx";
import useStrandedErrorToast from "../../../hooks/useStrandedErrorToast";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../../../lib/passwordCheck.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";

const TOKEN_EXPIRY_OPTIONS = [
  { value: "", label: "Never expires" },
  { value: "30", label: "Expires in 30 days" },
  { value: "90", label: "Expires in 90 days" },
  { value: "365", label: "Expires in a year" },
];

function formatWhen(unix) {
  if (!unix) return "Never";
  return new Date(unix * 1000).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
}

/**
 * Token row with measured-height animation so Usage log expand/collapse
 * resizes smoothly (CSS cannot transition height: auto).
 */
function AccessTokenItem({ token, nowUnix, usageFor, usageRows, usagePending, revokePending, onToggleUsage, onRevoke }) {
  const { outerRef, innerRef } = useAnimatedHeight();
  const expanded = usageFor === token.id;
  const expired = token.expires_at != null && token.expires_at <= nowUnix;

  return (
    <li
      ref={outerRef}
      className="overflow-hidden"
    >
      <div ref={innerRef}>
        <div className="flex items-center gap-2 px-4 py-1.5">
          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-sm font-mono truncate">{token.name}</p>
            <Pill>{token.last_used_at ? `Last used ${formatWhen(token.last_used_at)}` : "Never used"}</Pill>
            {token.expires_at != null && (
              <Pill variant={expired ? "warning" : "default"}>
                {expired ? "Expired" : "Expires"} {formatWhen(token.expires_at)}
              </Pill>
            )}
          </div>
          <ActionTooltipGroup className="flex items-center gap-1 shrink-0">
            <Button
              variant="ghost"
              size="iconSm"
              surface="primary"
              className={expanded ? "bg-secondary/10" : ""}
              tooltip={expanded ? "Hide usage log" : "Usage log"}
              aria-label={`${expanded ? "Hide" : "Show"} usage log for ${token.name || "this token"}`}
              aria-expanded={expanded}
              onClick={onToggleUsage}
            >
              <History size={ICON_SIZE.md} aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="iconSm"
              surface="primary"
              loading={revokePending}
              tooltip="Revoke token"
              aria-label={token.name ? `Revoke token ${token.name}` : "Revoke token"}
              onClick={onRevoke}
            >
              <Trash2 size={ICON_SIZE.md} aria-hidden="true" />
            </Button>
          </ActionTooltipGroup>
        </div>
        {expanded && (
          <div className="px-3 pb-3 pt-1">
            <ul className="rounded-large-element surface-secondary px-3 py-2.5 text-xs space-y-2">
              {usagePending ? (
                <li>Checking recent activity…</li>
              ) : usageRows.length === 0 ? (
                <li>No recent activity yet.</li>
              ) : (
                usageRows.map((row, i) => {
                  const label = row.action === "auth" && row.detail === "api"
                    ? "API access"
                    : `${row.action}${row.detail ? `: ${row.detail}` : ""}`;

                  return (
                    <li key={`${row.used_at}-${i}`} className="flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono truncate">{label}</span>
                        <span className="text-[11px] shrink-0">{formatWhen(row.used_at)}</span>
                      </div>
                      {row.client || row.origin ? (
                        <div className="text-[11px] flex items-center gap-1.5 truncate">
                          {row.client && <span>{row.client}</span>}
                          {row.client && row.origin && <span>·</span>}
                          {row.origin && <span>{row.origin}</span>}
                        </div>
                      ) : (
                        <div className="text-[11px] truncate">
                          Older activity before detailed logging
                        </div>
                      )}
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        )}
      </div>
    </li>
  );
}

AccessTokenItem.propTypes = {
  token: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string,
    last_used_at: PropTypes.number,
    expires_at: PropTypes.number,
  }).isRequired,
  nowUnix: PropTypes.number.isRequired,
  usageFor: PropTypes.string,
  usageRows: PropTypes.arrayOf(PropTypes.object).isRequired,
  usagePending: PropTypes.bool,
  revokePending: PropTypes.bool,
  onToggleUsage: PropTypes.func.isRequired,
  onRevoke: PropTypes.func.isRequired,
};

/**
 * Name and expiry for a new access token. The token itself shows on the
 * card after this closes, so it stays on screen until the person is done.
 * The caller re-keys it per opening, so every opening starts blank.
 *
 * @param {{ open: boolean, busy: boolean, error: string|null, onClose: () => void, onSubmit: (body: { name: string, days: string }) => void, onClearError?: () => void }} props
 */
function CreateTokenModal({ open, busy, error, onClose, onSubmit, onClearError }) {
  const [name, setName] = useState("");
  const [days, setDays] = useState("");
  const nameRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  return (
    <ModalCard open={open} title="New access token" onClose={onClose} initialFocusRef={nameRef}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) {
            onClearError?.();
            onSubmit({ name: name.trim(), days });
          }
        }}
      >
        <ShakeTarget shake={error} loading={busy}>
          <FieldLabel htmlFor="token-name" surface="secondary">
            Name this app so you can recognize it later
          </FieldLabel>
          <input
            id="token-name"
            className="w-full rounded-pill surface-primary border-2 border-secondary/30 px-5 py-2 text-sm outline-none focus:border-accent"
            placeholder="Kitchen Mac, photo backup, script"
            value={name}
            maxLength={100}
            ref={nameRef}
            onChange={(e) => {
              setName(e.target.value);
              onClearError?.();
            }}
          />
        </ShakeTarget>
        <Dropdown
          options={TOKEN_EXPIRY_OPTIONS}
          value={days}
          onChange={setDays}
          fullWidth
          bg="primary"
          aria-label="When this token stops working"
        />
        {error && <PageNotice variant="error">{error}</PageNotice>}
        <div className="flex gap-3">
          <Button variant="primary" type="submit" fullWidth loading={busy} disabled={!name.trim()}>
            <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
            Create access token
          </Button>
          <Button variant="outline" type="button" onClick={onClose} disabled={busy}>
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Cancel
          </Button>
        </div>
      </form>
    </ModalCard>
  );
}

CreateTokenModal.propTypes = {
  open: PropTypes.bool.isRequired,
  busy: PropTypes.bool.isRequired,
  error: PropTypes.string,
  onClose: PropTypes.func.isRequired,
  onSubmit: PropTypes.func.isRequired,
  onClearError: PropTypes.func,
};

/**
 * The signed-in person's own profile: the name everyone sees, and the
 * password that signs them in. A password change signs out every session —
 * this browser included — so the save lands on the login screen.
 */
function ProfileCard() {
  // Optional: unit surfaces render this card without an auth tree.
  const { user, refresh, endSession } = useOptionalAuth() || {};
  const { addToast } = useToast();
  const [name, setName] = useState(user?.display_name || "");
  const [nameError, setNameError] = useState(null);
  const [nameOpen, setNameOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordError, setPasswordError] = useState(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  // Asked when the new password is first entered, not when Change password is pressed.
  const breach = usePasswordBreachCheck(checkPasswordBreach);

  const nameClean = name.trim();
  const nameDirty = nameClean !== (user?.display_name || "");
  const passwordProblem = newPassword && !meetsPasswordPolicy(newPassword)
    ? passwordPolicyError(newPassword) || "Choose a stronger password."
    : null;

  const saveName = useMutation({
    mutationFn: () => patchJson("/api/v1/auth/me", { display_name: nameClean }),
    onSuccess: async () => {
      addToast({ type: "success", message: "Name saved." });
      setNameError(null);
      setName(nameClean);
      setNameOpen(false);
      await refresh?.();
    },
    onError: (err) => setNameError(apiErrorMessage(err, "Couldn't save your name. Try again.")),
  });

  const changePassword = useMutation({
    mutationFn: () => patchJson("/api/v1/auth/me", {
      current_password: currentPassword,
      new_password: newPassword,
    }),
    onSuccess: (data) => {
      // When the breach service could not answer, Luna allowed the password
      // unchecked and says so — the person should hear it, not guess it.
      addToast({
        type: data?.warning ? "info" : "success",
        message: "Password changed. Every browser and app is now signed out.",
        description: data?.warning || undefined,
        duration: data?.warning ? 10000 : undefined,
      });
      // Sign-in replaces this page in place, so the URL stays on Settings.
      endSession?.();
    },
    onError: (err) => setPasswordError(apiErrorMessage(err, "Couldn't change your password. Try again.")),
  });

  const isAdmin = user?.role === "admin";

  function openName() {
    setName(user?.display_name || "");
    setNameError(null);
    saveName.reset();
    setNameOpen(true);
  }

  function closeName() {
    if (saveName.isPending) return;
    setNameOpen(false);
    setName(user?.display_name || "");
    setNameError(null);
  }

  function openPassword() {
    setCurrentPassword("");
    setNewPassword("");
    setPasswordError(null);
    changePassword.reset();
    setPasswordOpen(true);
  }

  function closePassword() {
    if (changePassword.isPending) return;
    setPasswordOpen(false);
    setCurrentPassword("");
    setNewPassword("");
    setPasswordError(null);
  }

  /** Runs the breach check the person's machine can do, then saves. */
  async function submitPassword() {
    if (changePassword.isPending || breach.checkingFor(newPassword)) return;
    if (!currentPassword || !newPassword || passwordProblem) return;
    if ((await breach.run(newPassword)) === "breached") return;
    changePassword.mutate();
  }

  return (
    <SettingsCard icon={UserRound} title="You" index={-1}>
      {user && (
        <div className="flex items-center gap-3">
          <div className="h-12 w-12 rounded-full surface-primary flex items-center justify-center flex-shrink-0">
            <User size={ICON_SIZE.xl} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-primary truncate">
              {user.display_name || user.username}
            </p>
            {user.display_name && user.username !== user.display_name && (
              <p className="text-sm truncate">
                Signed in as {user.username}
              </p>
            )}
          </div>
          <span className="inline-flex items-center gap-1 rounded-chip bg-primary/10 px-2.5 py-1 text-xs text-primary shrink-0">
            <Shield size={ICON_SIZE.xs} aria-hidden="true" />
            {isAdmin ? "Admin" : "Member"}
            <InfoHint
              label={isAdmin ? "What Admin means" : "What Member means"}
              content={
                isAdmin
                  ? "An Admin can add users, change settings, manage drives, and open everything on this Luna except other people's private items."
                  : "A Member can use what is shared with them, plus their own albums and private folders. They cannot manage users, drives, or Luna settings."
              }
            />
          </span>
        </div>
      )}

      {/* The card only reports who you are signed in as. Changing either value
          happens in its own dialog, so the card stays a display and a stray
          keystroke cannot alter the account. */}
      {user && (
        <div className="mt-4 border-t border-primary/10">
          <SettingsRow
            label="Your name"
            description="The name other people see when you share or get shared with."
            className="px-0"
            stack
          >
            <div className="flex items-center justify-between gap-3">
              <InlinePill>{user.display_name || user.username}</InlinePill>
              <Button variant="outline" size="sm" onClick={openName}>
                <Pencil size={ICON_SIZE.sm} aria-hidden="true" />
                Change name
              </Button>
            </div>
          </SettingsRow>
          <SettingsRow
            label="Password"
            description="Changing your password signs you out in every browser and app, including this one. Each app then needs a new access token."
            className="px-0"
            stack
            hideDivider
          >
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={openPassword}>
                <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
                Change password
              </Button>
            </div>
          </SettingsRow>
        </div>
      )}

      <ModalCard open={nameOpen} title="Change your name" onClose={closeName}>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (nameClean && nameDirty && !saveName.isPending) saveName.mutate();
          }}
        >
          <p className="text-sm text-primary">
            Other people see this name when you share or get shared with.
          </p>
          <FormInput
            label="Name"
            name="profile-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
            autoComplete="name"
            placeholder="Your name"
            error={nameError}
            shakeEnabled={false}
            required
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" type="button" onClick={closeName} disabled={saveName.isPending}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
            <Button type="submit" loading={saveName.isPending} disabled={!nameClean || !nameDirty}>
              <Save size={ICON_SIZE.sm} aria-hidden="true" />
              Save name
            </Button>
          </div>
        </form>
      </ModalCard>

      <ModalCard open={passwordOpen} title="Change your password" onClose={closePassword}>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submitPassword();
          }}
        >
          <p className="text-sm text-primary">
            You sign out everywhere, including here, then sign back in with the new password.
          </p>
          <FormInput
            label="Current password"
            name="profile-current-password"
            type="password"
            icon="password"
            value={currentPassword}
            onChange={(e) => {
              setCurrentPassword(e.target.value);
              setPasswordError(null);
            }}
            autoComplete="current-password"
            placeholder="Enter current password"
            error={passwordError}
            shakeEnabled={false}
          />
          <FormInput
            label="New password"
            name="profile-new-password"
            type="password"
            icon="password"
            value={newPassword}
            onChange={(e) => {
              setNewPassword(e.target.value);
              setPasswordError(null);
            }}
            onBlur={() => breach.run(newPassword)}
            autoComplete="new-password"
            placeholder="Pick a new password"
            error={breach.breachMessageFor(newPassword) || null}
          />
          {newPassword ? <PasswordStrengthChecklist password={newPassword} /> : null}
          <div className="flex justify-end gap-2">
            <Button variant="outline" type="button" onClick={closePassword} disabled={changePassword.isPending}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
            <Button
              type="submit"
              loading={changePassword.isPending || breach.checkingFor(newPassword)}
              disabled={!currentPassword || !newPassword || Boolean(passwordProblem)}
            >
              <KeyRound size={ICON_SIZE.sm} aria-hidden="true" />
              Change password
            </Button>
          </div>
        </form>
      </ModalCard>
    </SettingsCard>
  );
}

export default function AccessCategory() {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const { endSession } = useOptionalAuth() || {};
  const [error, setError] = useState(null);
  const [tokenError, setTokenError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [createKey, setCreateKey] = useState(0);
  const [newToken, setNewToken] = useState(null);
  const [showQr, setShowQr] = useState(false);
  const [usageFor, setUsageFor] = useState(null);
  const [nowUnix] = useState(() => Math.floor(Date.now() / 1000));

  // The dashboard's "Create an access token" button asks for the window straight away, once.
  const location = useLocation();
  const openedFor = useRef("");
  useEffect(() => {
    if (!location.state?.openCreateToken || openedFor.current === location.key) return;
    openedFor.current = location.key;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- opens the window the dashboard asked for
    setCreating(true);
  }, [location.state, location.key]);

  const tokens = useQuery({
    queryKey: ["device-tokens"],
    queryFn: () => getJson("/api/v1/device-tokens"),
  });
  const usage = useQuery({
    queryKey: ["device-token-usage", usageFor],
    queryFn: () => getJson(`/api/v1/device-tokens/${usageFor}/usage`),
    enabled: Boolean(usageFor),
  });

  const signOutBrowsers = useMutation({
    mutationFn: () => postJson("/api/v1/auth/revoke-sessions", {}),
    onSuccess: () => {
      addToast({ type: "success", message: "Signed out of every browser." });
      // Sign-in replaces this page in place, so the URL stays on Settings.
      endSession?.();
    },
    onError: (err) => setError(apiErrorMessage(err, "Couldn't sign out of every browser. Try again.")),
  });

  const signOutApps = useMutation({
    mutationFn: () => postJson("/api/v1/auth/revoke-devices", {}),
    onSuccess: () => {
      addToast({ type: "success", message: "Signed out of every app." });
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      setUsageFor(null);
    },
    onError: (err) => setError(apiErrorMessage(err, "Couldn't sign out of every app. Try again.")),
  });

  const createToken = useMutation({
    mutationFn: (/** @type {{ name: string, days: string }} */ { name, days }) => postJson("/api/v1/device-tokens", {
      name,
      expires_in_days: days ? Number(days) : undefined,
    }),
    onSuccess: (data) => {
      addToast({ type: "success", message: "Token created." });
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      setNewToken(data);
      setShowQr(false);
      setCreating(false);
      setError(null);
      setTokenError(null);
    },
    onError: (err) => {
      // The create modal is open — it owns this error; don't strand it.
      setTokenError(apiErrorMessage(err, "Couldn't create the access token. Try again."));
    },
  });

  const revokeOne = useMutation({
    mutationFn: (id) => deleteJson(`/api/v1/device-tokens/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Token revoked." });
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      setUsageFor(null);
    },
    onError: (err) => setError(apiErrorMessage(err, "Couldn't revoke the access token. Try again.")),
  });

  const [revokeTarget, setRevokeTarget] = useState(null);

  useStrandedErrorToast(error, showQr, () => setError(null));

  const tokenList = tokens.data || [];

  return (
    <div className="space-y-4">

      <ProfileCard />

      <SettingsCard icon={Globe2} title="Browsers" padding={false} index={0}>
        <SettingsRow
          label="Sign out of Luna in every browser"
          description="Signs you out in every browser, including this one. Apps that use an access token keep working."
          stack
        >
          <Button
            variant="accent"
            loading={signOutBrowsers.isPending}
            onClick={() => signOutBrowsers.mutate()}
          >
            <LogOut size={ICON_SIZE.sm} aria-hidden="true" />
            Sign out of Luna in every browser
          </Button>
        </SettingsRow>
        <SettingsRow
          label="Sign out all apps"
          description="Stops every access token below from working. Each app on a phone or computer needs a new one."
          hideDivider
          stack
        >
          <Button
            variant="accent"
            loading={signOutApps.isPending}
            onClick={() => signOutApps.mutate()}
          >
            <LogOut size={ICON_SIZE.sm} aria-hidden="true" />
            Sign out all apps
          </Button>
        </SettingsRow>
      </SettingsCard>

      <SettingsCard icon={Smartphone} title="Apps and access tokens" index={1}>
        <p className="text-primary text-sm">
          A phone app, Luna Desktop, or script can keep working without typing
          your password each time.
        </p>

        {newToken?.token && (
          <div className="m-late mt-4 rounded-large-element surface-primary p-4 space-y-3">
            <p className="font-mono text-sm">Token ready</p>
            <p className="text-sm">
              Copy this token now. Luna does not show it again. Paste it into
              Luna Desktop or the phone app, or show it as a QR code.
            </p>
            <CopyableValue
              value={newToken.token}
              copyLabel="Copy token"
              ariaLabel="Access token"
              surface="primary"
              multiline
            />
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                surface="primary"
                onClick={() => setShowQr(true)}
              >
                <QrCode size={ICON_SIZE.sm} aria-hidden="true" />
                Show as QR code
              </Button>
              <Button
                variant="secondary"
                surface="primary"
                onClick={() => {
                  setShowQr(false);
                  setNewToken(null);
                }}
              >
                <Check size={ICON_SIZE.sm} aria-hidden="true" />
                Done
              </Button>
            </div>
            <PairingQrModal
              open={showQr}
              token={newToken.token}
              onClose={() => setShowQr(false)}
            />
          </div>
        )}

        <div className="mt-4 overflow-hidden rounded-large-element surface-primary">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4 pb-3">
            <p className="font-mono text-sm">Your access tokens</p>
            <Button
              variant="secondary"
              surface="primary"
              size="sm"
              onClick={() => {
                setTokenError(null);
                setCreateKey((k) => k + 1);
                setCreating(true);
              }}
            >
              <Plus size={ICON_SIZE.sm} aria-hidden="true" />
              New access token
            </Button>
          </div>
          {tokenList.length === 0 ? (
            <div className="px-4 pb-4">
              <Pill className="m-late">No apps or access tokens are set up yet.</Pill>
            </div>
          ) : (
            <ul className="m-late divide-y divide-secondary/10 border-t border-secondary/10">
              {tokenList.map((t) => (
                <AccessTokenItem
                  key={t.id}
                  token={t}
                  nowUnix={nowUnix}
                  usageFor={usageFor}
                  usageRows={usageFor === t.id ? (usage.data || []) : []}
                  usagePending={usageFor === t.id && usage.isPending}
                  revokePending={revokeOne.isPending && revokeOne.variables === t.id}
                  onToggleUsage={() => setUsageFor(usageFor === t.id ? null : t.id)}
                  onRevoke={() => setRevokeTarget(t)}
                />
              ))}
            </ul>
          )}
        </div>

        <ConfirmModal
          open={revokeTarget != null}
          variant="danger"
          title="Revoke this access token?"
          message={`${revokeTarget?.name ? `"${revokeTarget.name}"` : "This token"} will stop working right away. Any app or script using it will need a new token.`}
          confirmLabel="Revoke token"
          confirmIcon={Trash2}
          onClose={() => setRevokeTarget(null)}
          onConfirm={() => {
            revokeOne.mutate(revokeTarget.id);
            setRevokeTarget(null);
          }}
        />

        <CreateTokenModal
          key={createKey}
          open={creating}
          busy={createToken.isPending}
          error={tokenError}
          onClose={() => {
            setCreating(false);
            setTokenError(null);
          }}
          onClearError={() => setTokenError(null)}
          onSubmit={(body) => {
            setTokenError(null);
            createToken.mutate(body);
          }}
        />
      </SettingsCard>
    </div>
  );
}
