import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Laptop, Plus, QrCode, Smartphone, X } from "lucide-react";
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
  onIssued = undefined,
  onDiscarded = undefined,
}) {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const { address, pending: addressPending } = useLunaAddress();
  const [issued, setIssued] = useState(/** @type {{ id: string, code: string, flow: string } | null} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [otherName, setOtherName] = useState(reconnectName);
  const [files, setFiles] = useState(true);
  const [manageOtherApps, setManageOtherApps] = useState(false);
  const closedForIssue = useRef("");

  const createCode = useMutation({
    mutationFn: (/** @type {{ body: object, flow: string }} */ { body }) =>
      postJson("/api/v1/device-tokens", body),
    onSuccess: (data, { flow }) => {
      const code = data?.token || "";
      if (!data?.id || !code) {
        setError("Luna did not send a code. Try again.");
        return;
      }
      rememberDeviceCode(data.id, code);
      onIssued?.(data, code);
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      addToast({ type: "success", message: "Code created." });
      setError(null);
      if (flow === "computer") {
        openPairingLink(encodePairing(address, code));
        onClose();
        return;
      }
      setIssued({ id: data.id, code, flow });
    },
    onError: (err) => {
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

  // The phone finished signing in while the code was still on screen.
  useEffect(() => {
    if (!open || !issued || closedForIssue.current === issued.id) return;
    const current = devices.find((device) => device?.id === issued.id);
    if (current && !current.connecting && !current.needs_reconnect) {
      closedForIssue.current = issued.id;
      addToast({ type: "success", message: "Device added." });
      onClose();
    }
  }, [open, issued, devices, addToast, onClose]);

  const busy = createCode.isPending;
  const canceling = cancelCode.isPending;
  const creatingFlow = busy ? createCode.variables?.flow : "";

  function startPhone() {
    setError(null);
    createCode.mutate({
      body: { name: reconnectName || "Phone", enroll: true },
      flow: "phone",
    });
  }

  function startComputer() {
    setError(null);
    createCode.mutate({
      body: { name: reconnectName || "Luna Desktop", enroll: true },
      flow: "computer",
    });
  }

  function startOther() {
    const name = validName(otherName);
    if (!name) {
      setError(BAD_NAME);
      return;
    }
    setError(null);
    createCode.mutate({
      body: {
        name,
        enroll: true,
        files,
        manage_other_apps: manageOtherApps,
      },
      flow: "other",
    });
  }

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
          />
          {error ? <PageNotice variant="error">{error}</PageNotice> : null}
          <div className="flex justify-end">
            <Button
              variant="outline"
              onClick={() => cancelCode.mutate(issued.id)}
              loading={canceling}
              disabled={busy}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {error ? <PageNotice variant="error">{error}</PageNotice> : null}

          <section className="rounded-large-element surface-primary p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Smartphone size={ICON_SIZE.md} className="text-secondary" aria-hidden="true" />
              <h3 className="font-mono text-sm text-secondary">Phone</h3>
            </div>
            <Button
              variant="secondary"
              surface="primary"
              loading={creatingFlow === "phone"}
              disabled={busy || !address}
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
              disabled={busy || !address}
              onClick={startComputer}
            >
              Log into Luna Desktop
              <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
            </Button>
          </section>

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
                  maxLength={80}
                  onChange={(event) => {
                    setOtherName(event.target.value);
                    setError(null);
                  }}
                />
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
                disabled={busy || !address}
                onClick={startOther}
              >
                <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                Create code
              </Button>
            </div>
          </CollapsibleSection>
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
    connecting: PropTypes.bool,
    needs_reconnect: PropTypes.bool,
  })),
  onIssued: PropTypes.func,
  onDiscarded: PropTypes.func,
};
