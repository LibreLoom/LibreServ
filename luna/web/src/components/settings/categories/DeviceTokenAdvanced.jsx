import { useEffect, useRef, useState } from "react";
import { Check, Eye, RefreshCw, Save, Trash2, TriangleAlert, X } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CopyButton from "@libreloom/ui/components/ui/CopyButton.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { copyWithFeedback } from "@libreloom/ui/utils/clipboard.js";
import { apiErrorMessage, deleteJson, getJson, postJson, putJson } from "../../../lib/api";
import { connectState, isConnectBound } from "../../../lib/connectState.js";
import { DEVICE_TOKEN_FOCUS } from "../../../lib/deviceTokenLink.js";
import { formatDeviceToken, formatDeviceTokenInput, isValidDeviceToken, normalizeDeviceToken } from "../../../lib/deviceIdentity.js";
import { useOptionalAuth } from "../../../context/AuthContext";
import useNavigationIntent from "../../../hooks/useNavigationIntent.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const LUNA_CONNECT_URL = "https://connect.luna.libreloom.org";

/** A working link, not just a saved state: a rejected credential is already disconnected. */
const CONNECTED_COPY =
  "Luna's address and offsite backups stop. It stays in your account until you remove it on the Luna Connect website.";

/** A pairing window closes with the token, and Connect can reopen it from the website later. */
const PAIRING_COPY =
  "Luna stops contacting Luna Connect. This pairing window will lapse, and you can pair again later.";

const REMOVED_COPY = "Removing it does not change Luna Connect or remote access.";

/** One row on the page-colored pill, matching the Updates rows above it. */
function PillRow({ label, description, children }) {
  return (
    <div className="surface-primary rounded-chip px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-secondary text-sm">{label}</div>
        {description ? <div className="text-secondary text-xs mt-0.5">{description}</div> : null}
      </div>
      <div className="flex-shrink-0">{children}</div>
    </div>
  );
}

PillRow.propTypes = {
  label: PropTypes.node.isRequired,
  description: PropTypes.node,
  children: PropTypes.node,
};

/** The device token inside Settings -> About -> Advanced: its state for everyone, and set, replace, or show for Admins. */
export default function DeviceTokenAdvanced({ className = "" }) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const isAdmin = useOptionalAuth()?.user?.role === "admin";
  const [open, setOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [error, setError] = useState(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeError, setRemoveError] = useState(null);
  const [revealOpen, setRevealOpen] = useState(false);
  const [revealPassword, setRevealPassword] = useState("");
  const [revealedToken, setRevealedToken] = useState("");
  const [revealError, setRevealError] = useState(null);
  const [copied, setCopied] = useState(false);
  const revealAttempt = useRef(0);
  const { pending, value: focusValue, consume: consumeFocusIntent, locationKey } = useNavigationIntent("focus");
  const focusToken = pending && focusValue === DEVICE_TOKEN_FOCUS;
  const [focusRequest, setFocusRequest] = useState(focusToken ? 1 : 0);
  const seenFocusKey = useRef(focusToken ? locationKey : "");
  if (focusToken && seenFocusKey.current !== locationKey) {
    seenFocusKey.current = locationKey;
    setFocusRequest((count) => count + 1);
  }
  const sectionRef = useRef(/** @type {HTMLDivElement | null} */ (null));

  useEffect(() => {
    if (focusToken) consumeFocusIntent();
  }, [focusToken, consumeFocusIntent]);

  useEffect(() => {
    if (!focusRequest) return undefined;
    const frame = requestAnimationFrame(() => {
      sectionRef.current?.scrollIntoView?.({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest]);

  const status = useQuery({
    queryKey: ["connect-status"],
    queryFn: () => getJson("/api/v1/connect/status", { cache: "no-store" }),
    retry: false,
  });

  const saveToken = useMutation({
    mutationFn: () => putJson("/api/v1/connect/device-token", {
      device_token: normalizeDeviceToken(tokenInput),
    }),
    onSuccess: () => {
      addToast({ type: "success", message: "Device token saved." });
      setOpen(false);
      setError(null);
      setTokenInput("");
      queryClient.invalidateQueries({ queryKey: ["connect-status"] });
      queryClient.invalidateQueries({ queryKey: ["auth-status"] });
      queryClient.removeQueries({ queryKey: ["connect-active"] });
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't save the device token. Try again."));
    },
  });

  const removeToken = useMutation({
    mutationFn: () => deleteJson("/api/v1/connect/device-token"),
    onSuccess: () => {
      addToast({ type: "success", message: "Device token removed." });
      setRemoveOpen(false);
      setRemoveError(null);
      queryClient.invalidateQueries({ queryKey: ["connect-status"] });
      queryClient.invalidateQueries({ queryKey: ["auth-status"] });
      queryClient.removeQueries({ queryKey: ["connect-active"] });
    },
    onError: (err) => setRemoveError(apiErrorMessage(err, "Couldn't remove the device token. Try again.")),
  });

  const revealToken = useMutation({
    mutationFn: async () => {
      const attempt = revealAttempt.current;
      const data = await postJson("/api/v1/connect/device-token/reveal", {
        password: revealPassword,
      });
      return { data, attempt };
    },
    onSuccess: ({ data, attempt }) => {
      if (attempt !== revealAttempt.current) return;
      setRevealedToken(formatDeviceToken(data.device_token));
      setRevealPassword("");
      setRevealError(null);
    },
    onError: (err) => {
      haptic("error");
      setRevealError(apiErrorMessage(err, "Couldn't show the device token. Try again."));
    },
  });

  function openReveal() {
    revealAttempt.current += 1;
    setRevealPassword("");
    setRevealedToken("");
    setRevealError(null);
    setCopied(false);
    revealToken.reset();
    setRevealOpen(true);
  }

  function closeReveal() {
    revealAttempt.current += 1;
    setRevealOpen(false);
    setRevealPassword("");
    setRevealedToken("");
    setRevealError(null);
    setCopied(false);
    revealToken.reset();
  }

  async function copyRevealedToken() {
    await copyWithFeedback(revealedToken, setCopied);
  }

  const tokenSet = Boolean(status.data?.device_token_set);
  const state = connectState(status.data);
  const connected = isConnectBound(status.data);
  const pairing = state === "pairing";
  // A revoked Luna always carries the credential-rejected error, but the fix is on the website.
  const problem = state === "revoked" ? "" : (status.data?.connect_error || "");
  const rowDescription = tokenSet && connected
    ? "Changing or removing it disconnects this Luna from Luna Connect."
    : "Identifies this Luna to Luna Connect.";
  const tokenInvalid = tokenInput.trim() !== "" && !isValidDeviceToken(tokenInput);

  return (
    <>
      <div
        ref={sectionRef}
        data-settings-item="row"
        data-settings-focus="device-token"
        data-settings-keywords="device token token pairing setup code connect luna connect advanced"
        className={className}
      >
        <span data-settings-label className="sr-only" aria-hidden="true">Device token</span>
        <CollapsibleSection key={focusRequest} title="Device token" mono pill defaultOpen={focusRequest > 0}>
          {status.isPending ? (
            <p className="text-primary text-sm mb-3" role="status">
              Checking the device token…
            </p>
          ) : status.isError ? (
            <PageNotice variant="error" className="mb-3">
              <p>Luna couldn&apos;t load the device token.</p>
              <Button
                variant="outline"
                surface="primary"
                size="sm"
                onClick={() => status.refetch()}
              >
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Try again
              </Button>
            </PageNotice>
          ) : (
            <div className="m-late">
              {state === "revoked" ? (
                <PageNotice variant="error" className="mb-3">
                  Reconnect this Luna on the{" "}
                  <a
                    className="underline"
                    href={LUNA_CONNECT_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Luna Connect website
                  </a>{" "}
                  to repair the account link.
                </PageNotice>
              ) : null}
              {problem ? <PageNotice variant="error" className="mb-3">{problem}</PageNotice> : null}
              <div className="mb-1">
                <PillRow label="Device token" description={rowDescription}>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <InlinePill>{tokenSet ? "Set" : "Not set"}</InlinePill>
                    {isAdmin && tokenSet ? (
                      <Button variant="outline" surface="primary" size="sm" onClick={openReveal}>
                        <Eye size={ICON_SIZE.sm} aria-hidden="true" />
                        Show token
                      </Button>
                    ) : null}
                    {isAdmin ? (
                      <Button
                        variant="outline"
                        surface="primary"
                        size="sm"
                        onClick={() => {
                          setError(null);
                          saveToken.reset();
                          setTokenInput("");
                          setOpen(true);
                        }}
                      >
                        <Save size={ICON_SIZE.sm} aria-hidden="true" />
                        {tokenSet ? "Replace token" : "Set token"}
                      </Button>
                    ) : null}
                    {isAdmin && tokenSet ? (
                      <Button
                        variant="danger"
                        surface="primary"
                        size="sm"
                        onClick={() => {
                          setRemoveError(null);
                          removeToken.reset();
                          setRemoveOpen(true);
                        }}
                      >
                        <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                        Remove token
                      </Button>
                    ) : null}
                  </div>
                </PillRow>
              </div>
            </div>
          )}
        </CollapsibleSection>
      </div>

      <ConfirmModal
        open={removeOpen}
        variant="danger"
        icon={TriangleAlert}
        title="Remove device token?"
        message={connected
          ? `${CONNECTED_COPY} Your files are not affected.`
          : pairing
            ? `${PAIRING_COPY} Your files are not affected.`
            : `${REMOVED_COPY} Your files are not affected.`}
        confirmLabel="Remove device token"
        loading={removeToken.isPending}
        error={removeError}
        onClose={() => setRemoveOpen(false)}
        onConfirm={() => removeToken.mutate()}
      />

      <ModalCard
        open={open}
        title={tokenSet ? "Replace device token" : "Set device token"}
        onClose={() => setOpen(false)}
      >
        <div className="space-y-4">
          <p className="text-sm text-primary">
            Your device token is printed in the quick-start guide that came with your Luna, or shown when it was created in{" "}
            <a
              href={LUNA_CONNECT_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-accent underline-offset-4 hover:decoration-current m-state"
            >
              Luna Connect
            </a>
            .
          </p>
          {tokenSet && connected ? (
            <PageNotice variant="warning">
              Changing the device token disconnects this Luna from Luna Connect. Your backups stay there; disconnect this Luna on the website before pairing the new token.
            </PageNotice>
          ) : null}
          <div>
            <FieldLabel htmlFor="device-token-input" surface="secondary">
              Device token
            </FieldLabel>
            <input
              id="device-token-input"
              type="text"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              className="w-full rounded-pill surface-primary px-5 py-2 font-mono"
              value={tokenInput}
              onChange={(e) => {
                setTokenInput(formatDeviceTokenInput(e.target.value));
                setError(null);
              }}
              placeholder="****-****-****-****-****"
              aria-invalid={tokenInvalid}
            />
            {tokenInvalid ? (
              <InlineError className="mt-2">A device token has 20 letters and numbers.</InlineError>
            ) : null}
          </div>
          {error ? <PageNotice variant="error">{error}</PageNotice> : null}
          <div className="flex gap-2">
            <Button
              variant="primary"
              className="flex-1"
              loading={saveToken.isPending}
              disabled={!isValidDeviceToken(tokenInput)}
              onClick={() => saveToken.mutate()}
            >
              <Save size={ICON_SIZE.sm} aria-hidden="true" />
              Save token
            </Button>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={saveToken.isPending}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>
        </div>
      </ModalCard>

      <ModalCard open={revealOpen} title="Show device token" onClose={closeReveal}>
        {revealedToken ? (
          <div className="space-y-4">
            <p className="text-sm text-primary">This Luna&apos;s device token:</p>
            <p className="text-center">
              <InlinePill>{revealedToken}</InlinePill>
            </p>
            <p className="text-sm text-primary">
              Keep it private. It is proof of ownership when pairing this Luna or setting up its first Admin from another network.
            </p>
            <div className="flex gap-2">
              <CopyButton
                variant="outline"
                className="flex-1"
                copied={copied}
                label="Copy token"
                onClick={copyRevealedToken}
              />
              <Button variant="primary" className="flex-1" onClick={closeReveal}>
                <Check size={ICON_SIZE.sm} aria-hidden="true" />
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              revealToken.mutate();
            }}
          >
            <p className="text-sm text-primary">
              Enter your Luna password to see the device token.
            </p>
            <div>
              <FieldLabel htmlFor="device-token-password" surface="secondary">
                Your Luna password
              </FieldLabel>
              <input
                id="device-token-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                className="w-full rounded-pill surface-primary px-5 py-2"
                value={revealPassword}
                onChange={(event) => {
                  setRevealPassword(event.target.value);
                  setRevealError(null);
                }}
              />
            </div>
            {revealError ? <PageNotice variant="error">{revealError}</PageNotice> : null}
            <div className="flex gap-2">
              <Button
                type="submit"
                variant="primary"
                className="flex-1"
                loading={revealToken.isPending}
                disabled={!revealPassword}
              >
                <Eye size={ICON_SIZE.sm} aria-hidden="true" />
                Show token
              </Button>
              <Button type="button" variant="outline" onClick={closeReveal} disabled={revealToken.isPending}>
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Cancel
              </Button>
            </div>
          </form>
        )}
      </ModalCard>
    </>
  );
}

DeviceTokenAdvanced.propTypes = { className: PropTypes.string };
