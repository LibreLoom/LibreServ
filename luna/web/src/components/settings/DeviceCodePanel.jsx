import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import { encodePairing } from "../../lib/pairing.js";

/**
 * The code a phone scans or a manual client copies. The QR keeps its own
 * high-contrast palette on purpose; scanners need that contrast. This is a
 * barcode, not a themed surface.
 */
export default function DeviceCodePanel({
  code,
  address,
  pendingAddress = false,
  showQr = true,
  showAddress = false,
  staticToken = false,
}) {
  const canvasRef = useRef(/** @type {HTMLCanvasElement | null} */ (null));
  const stamp = `${address}:${code}`;
  const [failedFor, setFailedFor] = useState("");
  const failed = failedFor === stamp;

  useEffect(() => {
    if (!showQr || !code || !address) return undefined;
    let cancelled = false;
    import("qrcode").then((QRCode) => {
      if (cancelled || !canvasRef.current) return;
      return QRCode.toCanvas(
        canvasRef.current,
        encodePairing(address, code),
        { width: 240, margin: 2, errorCorrectionLevel: "M" },
      );
    }).catch(() => {
      if (!cancelled) setFailedFor(stamp);
    });
    return () => {
      cancelled = true;
    };
  }, [showQr, code, address, stamp]);

  return (
    <div className="rounded-large-element surface-primary p-4 space-y-3">
      {showQr ? (
        <div className="flex justify-center">
          {pendingAddress ? (
            <p className="text-secondary text-sm">Checking this Luna&apos;s address...</p>
          ) : failed ? (
            <p className="text-secondary text-sm">
              Could not draw the QR code. Copy the code instead.
            </p>
          ) : (
            <canvas
              ref={canvasRef}
              width={240}
              height={240}
              aria-label="QR code for Luna address and code"
            />
          )}
        </div>
      ) : null}

      {showAddress || failed ? (
        <div className="space-y-1">
          <p className="font-mono text-sm text-secondary">Luna address</p>
          {pendingAddress ? (
            <p className="text-secondary text-sm">Checking this Luna&apos;s address...</p>
          ) : (
            <CopyableValue
              value={address}
              copyLabel="Copy address"
              ariaLabel="Luna address"
              surface="primary"
            />
          )}
        </div>
      ) : null}

      <CopyableValue
        value={code}
        copyLabel="Copy code"
        ariaLabel="Code"
        surface="primary"
      />
      <p className="text-secondary text-sm">
        {staticToken
          ? "It stays active until you disconnect it, or until 90 days pass without it being used."
          : "This code works for 15 minutes."}
      </p>
    </div>
  );
}

DeviceCodePanel.propTypes = {
  code: PropTypes.string.isRequired,
  address: PropTypes.string,
  pendingAddress: PropTypes.bool,
  showQr: PropTypes.bool,
  showAddress: PropTypes.bool,
  staticToken: PropTypes.bool,
};
