import { useState } from "react";
import PropTypes from "prop-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import FormInput from "../common/forms/FormInput.jsx";
import { apiErrorMessage, postJson } from "../../lib/api.js";

import { LockOpen } from "lucide-react";

import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * A small password prompt that opens a locked drive.
 *
 * - `driveId`: a drive Luna already has. Anyone who can see the drive may unlock it.
 * - `deviceName`: an encrypted drive Luna hasn't added yet (the Add-drive window,
 *   Admin only). Unlocking it also adds it.
 *
 * A wrong password and a busy drive show inline under the field and shake it.
 * A lock-out after too many tries ("wait a few minutes"; lunad sends no clock,
 * so none is shown) shows inline without shaking and stops further tries until
 * the prompt opens again. Success is one toast. The password lives only in this
 * component's state and is cleared as soon as it is sent.
 *
 * @param {{
 *   driveId?: string,
 *   deviceName?: string,
 *   onUnlocked?: (result: any) => void,
 *   beforeSend?: () => Promise<void> | void,
 *   surface?: "primary" | "secondary",
 *   buttonLabel?: string,
 * }} props
 */
export default function UnlockPrompt({ driveId, deviceName, onUnlocked, beforeSend, surface = "secondary", buttonLabel = "Unlock" }) {
  const client = useQueryClient();
  const { addToast } = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [lockedOut, setLockedOut] = useState(false);
  const adding = Boolean(deviceName);
  const key = adding ? `add-${deviceName}` : driveId;

  const unlock = useMutation({
    mutationFn: async (/** @type {string} */ pw) => {
      // The Add-drive window's read-only look holds the disk; let go of it first.
      await beforeSend?.();
      return postJson(adding ? `/api/v1/drives/${encodeURIComponent(deviceName || "")}/unlock-and-add` : `/api/v1/drives/${driveId}/unlock`, { password: pw });
    },
    onSuccess: (result) => {
      addToast({ type: "success", message: adding ? "Drive unlocked and added." : "Drive unlocked." });
      setPassword("");
      setError("");
      setLockedOut(false);
      for (const queryKey of [["drives"], ["drives-detected"], ["drive-summary", driveId], ["backups"], ["drive-encryption", driveId]]) {
        client.invalidateQueries({ queryKey });
      }
      onUnlocked?.(result);
    },
    onError: (err) => {
      const out = /** @type {any} */ (err)?.code === "too_many_tries"
        || /** @type {any} */ (err)?.data?.locked_out === true;
      if (out) {
        // No field shake for a lock-out: the failure is the wait, not the text typed.
        haptic("error");
        setLockedOut(true);
      }
      setError(apiErrorMessage(err, "Luna couldn't unlock this drive. Try again."));
    },
  });

  const submit = (/** @type {import("react").FormEvent} */ e) => {
    e.preventDefault();
    if (!password || lockedOut || unlock.isPending) return;
    setError("");
    unlock.mutate(password);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" data-slot="unlock-prompt">
      <FormInput
        label="Drive password"
        name={`unlock-${key}`}
        type="password"
        icon="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => { setPassword(e.target.value); if (error) setError(""); }}
        error={error}
        shakeEnabled={!lockedOut}
        loading={unlock.isPending}
        surface={surface}
        className="mb-0"
      />
      <div>
        <Button type="submit" variant={surface === "primary" ? "secondary" : "primary"} surface={surface} loading={unlock.isPending} disabled={!password || lockedOut}><LockOpen size={ICON_SIZE.sm} aria-hidden="true" /> {buttonLabel}</Button>
      </div>
    </form>
  );
}

UnlockPrompt.propTypes = {
  driveId: PropTypes.string,
  deviceName: PropTypes.string,
  onUnlocked: PropTypes.func,
  beforeSend: PropTypes.func,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  buttonLabel: PropTypes.string,
};
