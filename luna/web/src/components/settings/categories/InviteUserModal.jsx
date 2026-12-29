import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Link2, X } from "lucide-react";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { apiErrorMessage, postJson } from "../../../lib/api";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import useAccessAddresses from "../../../hooks/useAccessAddresses.js";
import CreateUserForm from "../../common/forms/CreateUserForm";

const ROLE_OPTIONS = [
  { value: "user", label: "Member" },
  { value: "admin", label: "Admin" },
];

/** @param {{ token: string, onDone: () => void }} props */
function LinkReadyPanel({ token, onDone }) {
  const canvasRef = useRef(/** @type {HTMLCanvasElement | null} */ (null));
  const addresses = useAccessAddresses();
  const [failedFor, setFailedFor] = useState("");
  const base = addresses.data?.remote?.url || window.location.origin;
  const fullUrl = `${base.replace(/\/+$/, "")}/invite/${encodeURIComponent(token)}`;
  const qrFailed = failedFor === fullUrl;
  const noAddressReady = Boolean(addresses.data)
    && !addresses.data?.remote?.url
    && (addresses.data?.lan_blocked || !addresses.data?.local?.length);
  const showLink = !addresses.isLoading && !noAddressReady;

  useEffect(() => {
    let cancelled = false;
    import("qrcode").then((QRCode) => {
      if (cancelled || !showLink || !canvasRef.current) return;
      return QRCode.toCanvas(
        canvasRef.current,
        fullUrl,
        { width: 240, margin: 2, errorCorrectionLevel: "M" },
      );
    }).catch(() => {
      if (!cancelled) setFailedFor(fullUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [fullUrl, showLink]);

  // Say only what we know about where this link works. Do not offer a link to
  // copy until Luna's addresses are known, so it cannot be a temporary LAN URL
  // that gets replaced by the remote address moments later, or a local address
  // that is blocked right now.
  let reachLine = "This link works once, and stops working in 24 hours.";
  if (addresses.isLoading) reachLine = "Checking this Luna's address...";
  else if (addresses.data?.remote?.url) reachLine = "This link works once, from anywhere, and stops working in 24 hours.";
  else if (!noAddressReady && addresses.data) reachLine = "This link works once on the home network, and stops working in 24 hours.";
  else if (noAddressReady) reachLine = "No address is ready yet, so this link can't be opened until Luna is reachable. Wait a moment and try again.";

  return (
    <div className="space-y-4">
      <div className="rounded-large-element surface-primary p-4 space-y-3">
        {showLink ? (
          <>
            {qrFailed ? (
              <p className="text-secondary text-sm">Couldn't draw the QR code. Copy the link instead.</p>
            ) : (
              <div className="flex justify-center">
                <canvas ref={canvasRef} width={240} height={240} aria-label="QR code for invitation link" />
              </div>
            )}
            <CopyableValue
              value={fullUrl}
              copyLabel="Copy link"
              ariaLabel="Invitation link"
              surface="primary"
            />
          </>
        ) : null}
        <p className="text-secondary text-sm">{reachLine}</p>
      </div>
      <div className="flex justify-end">
        <Button variant="outline" surface="secondary" onClick={onDone}>
          <Check size={ICON_SIZE.sm} aria-hidden="true" />
          Done
        </Button>
      </div>
    </div>
  );
}

/**
 * Add a user via a single-use invitation link (the primary path), or set a
 * password for them directly (the secondary path in the same modal).
 *
 * @param {{
 *   open: boolean,
 *   onClose: () => void,
 *   onCreateUser: (body: any) => void,
 *   userBusy?: boolean,
 *   userError?: string | null,
 * }} props
 */
export default function InviteUserModal({
  open,
  onClose,
  onCreateUser,
  userBusy = false,
  userError = null,
}) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [mode, setMode] = useState(/** @type {"invite" | "password"} */ ("invite"));
  const [role, setRole] = useState("user");
  const [created, setCreated] = useState(/** @type {{ token: string } | null} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const wasOpen = useRef(open);

  const createInvite = useMutation({
    mutationFn: (/** @type {"user" | "admin"} */ invitedRole) =>
      postJson("/api/v1/users/invites", { role: invitedRole }),
    onMutate: () => setError(null),
    onSuccess: (data) => {
      addToast({ type: "success", message: "Invitation link created." });
      setCreated(data);
      queryClient.invalidateQueries({ queryKey: ["users-invites"] });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't create an invitation link. Try again."));
    },
  });

  const resetCreateInvite = createInvite.reset;
  // Reset once the dialog has closed so every reopen starts clean, including
  // an in-flight create that might otherwise finish after the next open.
  useEffect(() => {
    const wasShowing = wasOpen.current;
    wasOpen.current = open;
    if (!wasShowing || open) return;
    resetCreateInvite();
    setMode("invite");
    setRole("user");
    setCreated(null);
    setError(null);
  }, [open, resetCreateInvite]);

  return (
    <ModalCard
      open={open}
      title={created ? "Link ready" : "Add a user"}
      onClose={onClose}
      mobileFullscreen
    >
      {({ close }) => created ? (
        <LinkReadyPanel token={created.token} onDone={close} />
      ) : (
        <div className="space-y-4">
          <SegmentedControl
            options={[
              { value: "invite", label: "Invitation link" },
              { value: "password", label: "Set a password" },
            ]}
            value={mode}
            onChange={(value) => {
              setMode(/** @type {"invite" | "password"} */ (value));
              setError(null);
            }}
            className="w-full"
            aria-label="How to add a user"
          />

          {mode === "invite" ? (
            <>
              <p className="text-primary text-sm">
                They open the link, choose their own name, username, and password, and join right away.
              </p>
              <div className="flex items-center gap-3 px-5 py-2 bg-primary/10 rounded-pill">
                <span className="font-sans text-sm m-state shrink-0 inline-flex items-center gap-1.5">
                  Role
                  <InfoHint
                    label="Admin vs Member"
                    content={role === "admin"
                      ? "An Admin can add users, change settings, manage drives, and open everything on this Luna except other people's private items."
                      : "A Member can use what is shared with them, plus their own albums and private folders. They cannot manage users, drives, or Luna settings."}
                  />
                </span>
                <Dropdown
                  value={role}
                  onChange={setRole}
                  disabled={createInvite.isPending}
                  bg="primary"
                  aria-label="Role"
                  options={ROLE_OPTIONS}
                />
              </div>
              {error && <InlineError>{error}</InlineError>}
              <div className="flex gap-3 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  className="flex-1 py-3"
                  loading={createInvite.isPending}
                  onClick={() => createInvite.mutate(/** @type {"user" | "admin"} */ (role))}
                >
                  <Link2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Create link
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  surface="secondary"
                  onClick={close}
                  disabled={createInvite.isPending}
                >
                  <X size={ICON_SIZE.sm} aria-hidden="true" />
                  Cancel
                </Button>
              </div>
            </>
          ) : (
            <CreateUserForm
              onSubmit={onCreateUser}
              busy={userBusy}
              submitError={userError}
              onCancel={close}
            />
          )}
        </div>
      )}
    </ModalCard>
  );
}
