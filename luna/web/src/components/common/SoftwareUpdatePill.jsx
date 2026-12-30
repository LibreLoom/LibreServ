import { Link } from "react-router-dom";
import { Download } from "lucide-react";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import { useSoftwareUpdates } from "../../hooks/useSoftwareUpdates.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";

/**
 * SoftwareUpdatePill — shows in the dashboard header when a Luna software
 * update is available (admin only). Hidden when up to date or still checking.
 */
export default function SoftwareUpdatePill() {
  const { data, isLoading, error } = useSoftwareUpdates();

  if (isLoading || error || !data?.update_available) return null;

  const version = data.latest_version || "Update";
  const schedule = data.automatic !== false ? data.schedule : null;
  let label = `${version} ready`;
  let aria = `Software update ${version} available. Open Settings to install.`;
  if (data.applying || schedule?.status === "installing") {
    label = "Updating";
    aria = "Luna is installing an update.";
  } else if (schedule?.status === "failed") {
    label = "Update failed";
    aria = `The update to ${version} didn't install. Open Settings to try again.`;
  } else if (schedule?.status === "skipped") {
    label = `${version} ready`;
    aria = `Software update ${version} is available. Open Settings to install it.`;
  } else if (schedule?.status === "waiting") {
    label = "Update waiting";
    aria = `The update to ${version} is waiting for a quiet moment. Open Settings for details.`;
  } else if (schedule?.scheduled_label) {
    label = `Update ${schedule.short_label || "scheduled"}`;
    aria = `The update to ${version} will install on ${schedule.scheduled_label}. Open Settings for details.`;
  }

  return (
    <Link
      to="/settings#about"
      onClick={() => haptic("light")}
      data-slot="software-update-pill"
      data-header-item
      className="rounded-pill no-focus-outline focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 m-press"
      aria-label={aria}
    >
      <Pill variant="warning" className="hover:brightness-110">
        <Download size={ICON_SIZE.xs} strokeWidth={2.5} aria-hidden="true" />
        <span className="font-medium">{label}</span>
      </Pill>
    </Link>
  );
}
