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
 * A small password prompt that opens a physical LUKS drive (Admin only).
 * `deviceName` is the physical device, such as `sdb`. Unlocking adds the drive
 * when it wasn't added yet.
 *
 * A wrong password and a busy drive show inline under the field and shake it.
 * A lock-out after too many tries ("wait a few minutes"; lunad sends no clock,
 * so none is shown) shows inline without shaking and stops further tries until
 * the prompt opens again. Success is one toast. The password lives only in this
 * component's state and is cleared as soon as it is sent.
 *
 * @param {{
 *   deviceName: string,
 *   onUnlocked?: (result: any) => void,
 *   beforeSend?: () => Promise<void> | void,
 *   surface?: "primary" | "secondary",
 *   buttonLabel?: string,
 * }} props
 */
export default function UnlockPrompt({ deviceName, onUnlocked, beforeSend, surface = "secondary", buttonLabel = "Unlock" }) {
  const client = useQueryClient();
  const { addToast } = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [lockedOut, setLockedOut] = useState(false);

  const unlock = useMutation({
    mutationFn: async (/** @type {string} */ pw) => {
      // The Add-drive window's read-only look holds the disk; let go of it first.
      await beforeSend?.();
      return postJson(`/api/v1/drives/${encodeURIComponent(deviceName || "")}/unlock`, { password: pw });
    },
    onSuccess: (result) => {
      addToast({
        type: "success",
        message: result?.added ? "Drive unlocked and added." : "Drive unlocked.",
      });
      setPassword("");
      setError("");
      setLockedOut(false);
      for (const queryKey of [["drives"], ["drives-detected"], ["backups"], ["drive-encryption"]]) {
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
    if (!password || !deviceName || lockedOut || unlock.isPending) return;
    setError("");
    unlock.mutate(password);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" data-slot="unlock-prompt">
      <FormInput
        label="Drive password"
        name={`unlock-${deviceName}`}
        type="password"
        icon="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => { setPassword(e.target.value); if (error && !lockedOut) setError(""); }}
        error={error}
        shakeEnabled={!lockedOut}
        loading={unlock.isPending}
        disabled={lockedOut}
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
  deviceName: PropTypes.string.isRequired,
  onUnlocked: PropTypes.func,
  beforeSend: PropTypes.func,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  buttonLabel: PropTypes.string,
};
