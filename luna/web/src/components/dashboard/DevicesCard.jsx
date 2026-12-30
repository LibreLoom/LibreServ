import { memo, useEffect, useState } from "react";
import PropTypes from "prop-types";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Download, Laptop, Plus, Smartphone, X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { getJson } from "../../lib/api.js";
import { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL } from "../../lib/appDownloads.js";
import { M3_TIME } from "@libreloom/ui/motion/index.js";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { useSpringExpand } from "@libreloom/ui/hooks/useSpringExpand.js";

export const DEVICES_CARD_DISMISS_KEY = "luna-devices-card-dismissed";

function readDismissed() {
  try {
    return localStorage.getItem(DEVICES_CARD_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Tells people the Luna apps exist and sends them to Settings -> Devices. It
 * shows on the dashboard after setup, because an app is added from the signed-in
 * browser. It goes away for good when dismissed or when a device is already added.
 */
function DevicesCard() {
  const [dismissed, setDismissed] = useState(readDismissed);
  // Unfold only after the card has had a frame at zero height, so the sections
  // below it ease down instead of jumping.
  const [arrived, setArrived] = useState(false);
  const devices = useQuery({
    queryKey: ["device-tokens"],
    queryFn: () => getJson("/api/v1/device-tokens"),
    enabled: !dismissed,
  });

  const list = Array.isArray(devices.data) ? devices.data : [];
  const hasDevice = list.length > 0;
  // Wait for the answer so the card never flashes at someone who already added a device.
  const show = !dismissed && !devices.isLoading && !devices.isError && !hasDevice;
  const { present } = usePresence(show, { exit: M3_TIME.resize });
  const open = show && arrived;
  const { outerRef, innerRef } = useSpringExpand(open);

  useEffect(() => {
    if (!show || arrived) return;
    const frame = requestAnimationFrame(() => setArrived(true));
    return () => cancelAnimationFrame(frame);
  }, [show, arrived]);

  if (!present) return null;

  function dismiss() {
    try {
      localStorage.setItem(DEVICES_CARD_DISMISS_KEY, "1");
    } catch {
      // Private mode: it hides for this visit only.
    }
    setDismissed(true);
  }

  return (
    <section
      ref={outerRef}
      aria-label="Luna apps"
      style={/** @type {any} */ ({
        marginBottom: open ? 0 : "-2rem",
        opacity: open ? 1 : 0,
      })}
      inert={!open || undefined}
      className="m-slide overflow-clip"
    >
      <div ref={innerRef} className="min-h-0 px-8">
      <Card icon={Smartphone} title="Luna apps">
        <div className="space-y-4">
          <p className="text-primary text-sm">
            Back up your phone and computer to Luna. Add a device in <PathTrail steps={["Settings", "Devices"]} />.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <AppRow
              icon={Smartphone}
              title="Mobile app"
              detail="Back up your phone's photos."
              label="Download for Android"
              href={MOBILE_APP_DOWNLOAD_URL}
            />
            <AppRow
              icon={Laptop}
              title="Luna Desktop"
              detail="Back up and sync folders."
              label="Download Luna Desktop"
              href={DESKTOP_APP_DOWNLOAD_URL}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" asChild>
              <Link to="/settings#devices" state={{ openAddDevice: true }}>
                <Plus size={ICON_SIZE.sm} aria-hidden="true" />
                Add a device
              </Link>
            </Button>
            <Button size="sm" variant="outline" onClick={dismiss}>
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Not now
            </Button>
          </div>
        </div>
      </Card>
      </div>
    </section>
  );
}

export default memo(DevicesCard);

/** One app: what it does and where to get it, on a panel inside the card. */
function AppRow({ icon: Icon, title, detail, label, href }) {
  return (
    <div className="surface-primary rounded-large-element p-4 flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <Icon size={ICON_SIZE.lg} className="mt-0.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="font-mono text-base">{title}</p>
          <p className="text-xs">{detail}</p>
        </div>
      </div>
      <Button size="sm" variant="outline" surface="primary" className="self-start" asChild>
        <a href={href} target="_blank" rel="noopener noreferrer"><Download size={ICON_SIZE.sm} aria-hidden="true" />{label}</a>
      </Button>
    </div>
  );
}

AppRow.propTypes = {
  icon: PropTypes.elementType.isRequired,
  title: PropTypes.string.isRequired,
  detail: PropTypes.string.isRequired,
  label: PropTypes.string.isRequired,
  href: PropTypes.string.isRequired,
};
