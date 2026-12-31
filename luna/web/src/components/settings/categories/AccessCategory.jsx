import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe2, KeyRound, LogOut, Pencil, Save, Shield, User, UserRound } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import PasswordStrengthChecklist from "@libreloom/ui/components/common/PasswordStrengthChecklist.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import FormInput from "../../common/forms/FormInput";
import PeopleSettingsCard from "./PeopleSettingsCard.jsx";
import {
  DeleteFaceDataDialog,
  TurnOffPeopleDialog,
} from "../../photos/PeopleDialogs.jsx";
import { deleteJson, getJson, postJson, patchJson, putJson, apiErrorMessage } from "../../../lib/api";
import { invalidatePeopleQueries } from "../../../lib/photosPeople.js";
import { meetsPasswordPolicy, passwordPolicyError } from "@libreloom/ui/lib/passwordPolicy.js";
import useStrandedErrorToast from "../../../hooks/useStrandedErrorToast";
import usePasswordBreachCheck from "@libreloom/ui/hooks/usePasswordBreachCheck.js";
import { checkPasswordBreach } from "../../../lib/passwordCheck.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";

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
    onSuccess: () => {
      addToast({
        type: "success",
        message: "Password changed. Every browser, app, and device is now signed out.",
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
    <SettingsCard
      icon={UserRound}
      title="You"
      index={-1}
      noHeightAnim={false}
      keywords={["profile", "account", "user", "name", "password", "sign in", "login", "credentials", "security"]}
    >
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
            keywords={["display name", "profile", "account", "username", "change name"]}
          >
            <div className="flex justify-end">
              <Button variant="outline" size="sm" onClick={openName}>
                <Pencil size={ICON_SIZE.sm} aria-hidden="true" />
                Change name
              </Button>
            </div>
          </SettingsRow>
          <SettingsRow
            label="Password"
            description="Changing your password signs you out in every browser, app, and device, including this one. Apps and devices then need a new code."
            className="px-0"
            stack
            hideDivider
            keywords={["passcode", "credentials", "sign in", "login", "change password", "security"]}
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
          <div className="flex justify-end">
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
          <div className="flex justify-end">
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

/**
 * Admin-only People in photos controls: the feature switch, low-memory note,
 * delete face data and its two confirmation dialogs.
 */
function PeopleSettingsSection() {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [turnOffOpen, setTurnOffOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [pendingDrives, setPendingDrives] = useState(/** @type {Array<string|object>} */ ([]));
  const [error, setError] = useState("");

  const settingsQuery = useQuery({
    queryKey: ["photos-people-settings"],
    queryFn: ({ signal }) => getJson("/api/v1/photos/people/settings", { signal }),
    retry: false,
  });

  function refreshPeopleQueries() {
    invalidatePeopleQueries(queryClient);
  }

  const setEnabled = useMutation({
    /** @param {boolean} enabled */
    mutationFn: (enabled) => putJson("/api/v1/photos/people/settings", { enabled }),
    onSuccess: (_data, enabled) => {
      setError("");
      setTurnOffOpen(false);
      if (enabled) setPendingDrives([]);
      addToast({
        type: "success",
        message: enabled ? "People in photos turned on." : "People in photos turned off.",
      });
      refreshPeopleQueries();
    },
    onError: (err, enabled) => {
      setError(
        apiErrorMessage(
          err,
          enabled
            ? "Luna couldn't turn on people in photos. Try again."
            : "Luna couldn't turn off people in photos. Try again.",
        ),
      );
    },
  });

  const deleteData = useMutation({
    mutationFn: () => deleteJson("/api/v1/photos/people"),
    onSuccess: (data) => {
      setError("");
      setPendingDrives(Array.isArray(data?.pending_drives) ? data.pending_drives : []);
      setDeleteOpen(false);
      addToast({ type: "success", message: "Face data deleted." });
      refreshPeopleQueries();
    },
    onError: (err) => {
      setError(apiErrorMessage(err, "Luna couldn't delete face data. Try again."));
    },
  });

  const busy = setEnabled.isPending || deleteData.isPending;
  const queryError = settingsQuery.isError
    ? apiErrorMessage(settingsQuery.error, "Luna couldn't load people in photos settings. Try again.")
    : "";
  const settings =
    settingsQuery.data && typeof settingsQuery.data === "object" && !Array.isArray(settingsQuery.data)
      ? settingsQuery.data
      : {};

  return (
    <>
      <PeopleSettingsCard
        settings={settings}
        pendingDrives={pendingDrives}
        busy={busy || (settingsQuery.isLoading && !settingsQuery.data)}
        error={error || queryError}
        onToggle={(next) => {
          setError("");
          if (next) setEnabled.mutate(true);
          else setTurnOffOpen(true);
        }}
        onDelete={() => {
          setError("");
          setDeleteOpen(true);
        }}
      />
      <TurnOffPeopleDialog
        open={turnOffOpen}
        busy={setEnabled.isPending}
        error={error}
        onClose={() => {
          if (setEnabled.isPending) return;
          setTurnOffOpen(false);
          setError("");
        }}
        onConfirm={() => setEnabled.mutate(false)}
      />
      <DeleteFaceDataDialog
        open={deleteOpen}
        busy={deleteData.isPending}
        error={error}
        pendingDrives={pendingDrives}
        onClose={() => {
          if (deleteData.isPending) return;
          setDeleteOpen(false);
          setError("");
        }}
        onConfirm={() => deleteData.mutate()}
      />
    </>
  );
}

export default function AccessCategory() {
  const { addToast } = useToast();
  const { user, endSession } = useOptionalAuth() || {};
  const isAdmin = user?.role === "admin";
  const [error, setError] = useState(null);

  const signOutBrowsers = useMutation({
    mutationFn: () => postJson("/api/v1/auth/revoke-sessions", {}),
    onSuccess: () => {
      addToast({ type: "success", message: "Signed out of every browser." });
      // Sign-in replaces this page in place, so the URL stays on Settings.
      endSession?.();
    },
    onError: (err) => setError(apiErrorMessage(err, "Couldn't sign out of every browser. Try again.")),
  });

  useStrandedErrorToast(error, false, () => setError(null));

  return (
    <div className="space-y-4">
      <ProfileCard />

      {isAdmin && <PeopleSettingsSection />}

      <SettingsCard
        icon={Globe2}
        title="Browsers"
        padding={false}
        index={0}
        noHeightAnim={false}
        keywords={["browser", "browsers", "sessions", "sign out", "logout", "log out", "security"]}
      >
        <SettingsRow
          label="Sign out of Luna in every browser"
          description="Signs you out in every browser, including this one. Apps and devices keep working."
          hideDivider
          stack
          keywords={["logout", "log out", "sign out everywhere", "revoke sessions", "browsers"]}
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
      </SettingsCard>
    </div>
  );
}
