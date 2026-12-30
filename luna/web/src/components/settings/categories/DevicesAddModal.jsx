import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Check, Laptop, Plus, QrCode, Smartphone, X } from "lucide-react";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage, deleteJson, postJson } from "../../../lib/api.js";
import { encodePairing, openPairingLink } from "../../../lib/pairing.js";
import { forgetDeviceCode, rememberDeviceCode } from "../../../lib/deviceCodes.js";
import useLunaAddress from "../../../hooks/useLunaAddress.js";
import DeviceCodePanel from "../DeviceCodePanel.jsx";

const BAD_NAME = "Give this device a name between 1 and 80 characters.";

function validName(value) {
  const name = String(value || "").trim();
  return name && Array.from(name).length <= 80 ? name : "";
}

/**
 * The one Add a device flow: a phone QR code, a Luna Desktop handoff, or the
 * advanced path for another app or script. The browser creates the code; the
 * companion app redeems it and rotates it from then on.
 */
export default function DevicesAddModal({
  open,
  onClose,
  reconnectName = "",
  devices = [],
  devicesLoaded = false,
  onIssued = undefined,
  onDiscarded = undefined,
}) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const { address, pending: addressPending } = useLunaAddress({ enabled: open });
  const [issued, setIssued] = useState(/** @type {{ id: string, code: string, flow: string, name: string, priorIds: string[], createdAt: number | null } | null} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [errorScope, setErrorScope] = useState(/** @type {"general" | "other"} */ ("general"));
  const [otherName, setOtherName] = useState(reconnectName);
  const [files, setFiles] = useState(true);
  const [manageOtherApps, setManageOtherApps] = useState(false);
  const closedForIssue = useRef("");
  const observedIssuedIds = useRef(new Set());

  const createCode = useMutation({
    mutationFn: (/** @type {{ body: object, flow: string, priorIds: string[], name: string }} */ { body }) =>
      postJson("/api/v1/device-tokens", body),
    onSuccess: (data, { flow, priorIds, name }) => {
      const code = data?.token || "";
      if (!data?.id || !code) {
        setErrorScope("general");
        setError("Luna did not send a code. Try again.");
        return;
      }
      if (flow === "phone") {
        rememberDeviceCode(data.id, code);
        onIssued?.(data, code);
      }
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      addToast({ type: "success", message: "Code created." });
      setError(null);
      if (flow === "computer") {
        openPairingLink(encodePairing(address, code));
        onClose();
        return;
      }
      const createdAt = data.created_at != null && Number.isFinite(Number(data.created_at))
        ? Number(data.created_at)
        : null;
      observedIssuedIds.current.delete(data.id);
      setIssued({ id: data.id, code, flow, name, priorIds, createdAt });
    },
    onError: (err, variables) => {
      setErrorScope(variables?.flow === "other" ? "other" : "general");
      setError(apiErrorMessage(err, "Couldn't create a code. Try again."));
    },
  });

  const cancelCode = useMutation({
    mutationFn: (/** @type {string} */ id) => deleteJson(`/api/v1/device-tokens/${id}`),
    onSuccess: (_, id) => {
      forgetDeviceCode(id);
      onDiscarded?.(id);
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      addToast({ type: "success", message: "Code canceled." });
      setIssued(null);
      onClose();
    },
    onError: (err) => {
      setError(apiErrorMessage(err, "Couldn't cancel this code. Try again."));
    },
  });

  // The app redeemed the code and rotated the row to a new id in the same
  // chain. Only a flow whose own issued row was observed connecting and then
  // stopped connecting may match a newly listed active row.
  if (issued) {
    const own = devices.find((device) => device?.id === issued.id);
    if (own?.connecting) observedIssuedIds.current.add(issued.id);
  }
  const ownStillConnecting = Boolean(issued && devices.some((device) =>
    device?.id === issued.id && device.connecting));
  const completed = issued
    && issued.flow !== "other"
    && observedIssuedIds.current.has(issued.id)
    && !ownStillConnecting
    && devices.some((device) => {
      if (!device || issued.priorIds.includes(device.id)) return false;
      if (device.name !== issued.name || device.connecting || device.needs_reconnect) return false;
      if (issued.createdAt == null) return true;
      if (device.created_at == null) return true;
      const createdAt = Number(device.created_at);
      return !Number.isFinite(createdAt) || createdAt >= issued.createdAt;
    })
    ? issued
    : null;

  useEffect(() => {
    if (!open || !completed || closedForIssue.current === completed.id) return;
    closedForIssue.current = completed.id;
    forgetDeviceCode(completed.id);
    onDiscarded?.(completed.id);
    addToast({ type: "success", message: "Device added." });
    onClose();
  }, [open, completed, addToast, onClose, onDiscarded]);

  const busy = createCode.isPending;
  const canceling = cancelCode.isPending;
  const creatingFlow = busy ? createCode.variables?.flow : "";

  /** @param {Record<string, any>} body @param {string} flow */
  function startFlow(body, flow) {
    if (!devicesLoaded) return;
    const priorIds = devices
      .map((device) => device?.id)
      .filter(Boolean);
    createCode.mutate({ body, flow, priorIds, name: String(body.name) });
  }

  function startPhone() {
    setError(null);
    startFlow({ name: reconnectName || "Phone", enroll: true }, "phone");
  }

  function startComputer() {
    setError(null);
    startFlow({ name: reconnectName || "Luna Desktop", enroll: true }, "computer");
  }

  function startOther() {
    if (reconnectName) return;
    const name = validName(otherName);
    if (!name) {
      setErrorScope("other");
      setError(BAD_NAME);
      return;
    }
    setError(null);
    startFlow({
      name,
      rotate: false,
      files,
      manage_other_apps: manageOtherApps,
    }, "other");
  }

  function cancelIssued() {
    if (!issued || completed || cancelCode.isPending) return;
    cancelCode.mutate(issued.id);
  }

  const cancelDisabled = busy || Boolean(completed);
  const showTopError = Boolean(error) && !(errorScope === "other" && !issued);
  const staticToken = issued?.flow === "other";

  return (
    <ModalCard
      open={open}
      title="Add a device"
      onClose={onClose}
      size="md"
      mobileFullscreen
    >
      {issued ? (
        <div className="space-y-4">
          <DeviceCodePanel
            code={issued.code}
            address={address}
            pendingAddress={addressPending}
            showQr={issued.flow === "phone"}
            showAddress={issued.flow === "other"}
            staticToken={staticToken}
          />
          {error ? <PageNotice variant="error">{error}</PageNotice> : null}
          <div className="flex justify-end">
            {staticToken ? (
              <Button
                variant="outline"
                onClick={() => {
                  setIssued(null);
                  onClose();
                }}
              >
                <Check size={ICON_SIZE.sm} aria-hidden="true" />
                Done
              </Button>
            ) : (
              <Button
                variant="outline"
                onClick={cancelIssued}
                loading={canceling}
                disabled={cancelDisabled}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Cancel
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {showTopError && error ? <PageNotice variant="error">{error}</PageNotice> : null}

          <section className="rounded-large-element surface-primary p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Smartphone size={ICON_SIZE.md} className="text-secondary" aria-hidden="true" />
              <h3 className="font-mono text-sm text-secondary">Phone</h3>
            </div>
            <Button
              variant="secondary"
              surface="primary"
              loading={creatingFlow === "phone"}
              disabled={busy || !address || !devicesLoaded}
              onClick={startPhone}
            >
              <QrCode size={ICON_SIZE.sm} aria-hidden="true" />
              Show a code to scan with the Luna app.
            </Button>
          </section>

          <section className="rounded-large-element surface-primary p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Laptop size={ICON_SIZE.md} className="text-secondary" aria-hidden="true" />
              <h3 className="font-mono text-sm text-secondary">Computer</h3>
            </div>
            <p className="text-secondary text-sm">
              Connect Luna Desktop on this computer.
            </p>
            <Button
              variant="secondary"
              surface="primary"
              loading={creatingFlow === "computer"}
              disabled={busy || !address || !devicesLoaded}
              onClick={startComputer}
            >
              Log into Luna Desktop
              <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </section>

          {!reconnectName ? (
            <CollapsibleSection title="Advanced" pill>
              <div className="space-y-4 pt-3">
                <h3 className="font-mono text-sm text-primary">Other app or script</h3>
                <div>
                  <FieldLabel htmlFor="device-other-name" surface="secondary">
                    Name
                  </FieldLabel>
                  <input
                    id="device-other-name"
                    className="w-full rounded-pill surface-primary border-2 border-secondary/30 px-5 py-2 text-sm outline-none focus:border-accent"
                    placeholder="Backup script, camera, notes app"
                    value={otherName}
                    onChange={(event) => {
                      setOtherName(event.target.value);
                      setError(null);
                    }}
                  />
                  {error && errorScope === "other" ? (
                    <div className="mt-2">
                      <PageNotice variant="error">{error}</PageNotice>
                    </div>
                  ) : null}
                </div>
                <Toggle
                  label="Files"
                  checked={files}
                  onChange={setFiles}
                  surface="secondary"
                />
                <Toggle
                  label="Manage other apps"
                  checked={manageOtherApps}
                  onChange={setManageOtherApps}
                  surface="secondary"
                />
                <Button
                  variant="primary"
                  size="sm"
                  loading={creatingFlow === "other"}
                  disabled={busy || !address || !devicesLoaded}
                  onClick={startOther}
                >
                  <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                  Create code
                </Button>
              </div>
            </CollapsibleSection>
          ) : null}
        </div>
      )}
    </ModalCard>
  );
}

DevicesAddModal.propTypes = {
  open: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  reconnectName: PropTypes.string,
  devices: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    created_at: PropTypes.number,
    connecting: PropTypes.bool,
    needs_reconnect: PropTypes.bool,
  })),
  devicesLoaded: PropTypes.bool,
  onIssued: PropTypes.func,
  onDiscarded: PropTypes.func,
};
