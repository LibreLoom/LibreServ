import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Download, KeyRound, Laptop, Smartphone, X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import PathTrail from "@libreloom/ui/components/common/PathTrail.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { getJson } from "../../lib/api.js";
import { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL } from "../../lib/appDownloads.js";
import { M3_TIME, PRESENCE_SLACK_MS } from "@libreloom/ui/motion/index.js";

/** How long the card takes to fold away, in ms. Matches m-expand-margin's
 * default spatial spring, plus a frame of slack before unmounting. */
const FOLD_MS = M3_TIME.resize + PRESENCE_SLACK_MS;

export const DEVICES_CARD_DISMISS_KEY = "luna-devices-card-dismissed";

function readDismissed() {
  try {
    return localStorage.getItem(DEVICES_CARD_DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Tells people the Luna apps exist and sends them to Settings -> Security. It shows on the
 * dashboard after setup, because an app signs in with an access token that only exists once
 * the account does. It goes away for good when it is dismissed or when the person already has
 * an access token (they found the apps themselves).
 */
export default function DevicesCard() {
  const [dismissed] = useState(readDismissed);
  // "in" once the card has had a frame to unfold; "out" while it folds away after Not now.
  const [fold, setFold] = useState(/** @type {"pre" | "in" | "out" | "gone"} */ ("pre"));
  const tokens = useQuery({
    queryKey: ["device-tokens"],
    queryFn: () => getJson("/api/v1/device-tokens"),
    enabled: !dismissed,
  });

  const list = Array.isArray(tokens.data) ? tokens.data : tokens.data?.tokens;
  const hasToken = Array.isArray(list) && list.some((token) => !token.revoked);
  // Wait for the answer so the card never flashes at someone who already has a token.
  const show = !dismissed && !tokens.isLoading && !tokens.isError && !hasToken;

  // Unfold on arrival (from zero height) so the sections below it ease down instead of jumping.
  useEffect(() => {
    if (!show || fold !== "pre") return;
    const frame = requestAnimationFrame(() => setFold("in"));
    return () => cancelAnimationFrame(frame);
  }, [show, fold]);

  // Unmount once the fold has finished. A timer, not transitionend: reduced motion has no transition.
  useEffect(() => {
    if (fold !== "out") return;
    const timer = setTimeout(() => setFold("gone"), FOLD_MS);
    return () => clearTimeout(timer);
  }, [fold]);

  if (!show || fold === "gone") return null;

  function dismiss() {
    try {
      localStorage.setItem(DEVICES_CARD_DISMISS_KEY, "1");
    } catch {
      // Private mode: it hides for this visit only.
    }
    setFold("out");
  }

  const open = fold === "in";
  return (
    <section
      aria-label="Luna apps"
      style={/** @type {any} */ ({ "--m-expand-margin": "-2rem" })}
      inert={!open || undefined}
      className="m-expand-margin"
      data-open={open ? "true" : "false"}
    >
      <div className="min-h-0 overflow-hidden px-8">
      <Card icon={Smartphone} title="Luna apps">
        <div className="space-y-4">
          <p className="text-primary text-sm">
            Back up your phone and computer to Luna. Each app signs in with an access token you create here or in <PathTrail steps={["Settings", "Security"]} />.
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
              <Link to="/settings#security" state={{ openCreateToken: true }}><KeyRound size={ICON_SIZE.sm} aria-hidden="true" /> Create an access token</Link>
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
