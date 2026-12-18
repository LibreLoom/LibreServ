import PropTypes from "prop-types";
import { Minus, Plus } from "lucide-react";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";

/**
 * Static stand-in for the top-left zoom pill while a map is still loading.
 * It holds the same slot so the real control does not appear from nowhere.
 *
 * @param {{ className?: string }} props
 */
export function MapZoomControlPlaceholder({ className = "" }) {
  return (
    <div
      data-slot="map-zoom-control-placeholder"
      aria-hidden="true"
      className={cn(
        "absolute top-2 left-2 z-[400] flex flex-col items-center rounded-pill surface-primary border border-secondary/30 p-0.5",
        className,
      )}
    >
      <span className="flex h-6 w-6 items-center justify-center">
        <Plus size={13} aria-hidden="true" />
      </span>
      <span className="h-px w-4 bg-secondary/20" aria-hidden="true" />
      <span className="flex h-6 w-6 items-center justify-center">
        <Minus size={13} aria-hidden="true" />
      </span>
    </div>
  );
}

MapZoomControlPlaceholder.propTypes = {
  className: PropTypes.string,
};

/**
 * Map-shaped placeholder box with the zoom control slot already in place.
 * The caller supplies the footprint (card, border, height) so the loaded map
 * can replace it without moving anything around it.
 *
 * @param {{
 *   className?: string,
 *   loading?: boolean,
 *   loadingLabel?: string,
 * }} props
 */
export default function MapPlaceholder({
  className = "",
  loading = false,
  loadingLabel = "",
}) {
  return (
    <div
      data-slot="map-placeholder"
      role={loading ? "status" : undefined}
      aria-live={loading ? "polite" : undefined}
      className={cn(
        "relative isolate flex min-h-0 flex-1 flex-col overflow-hidden surface-primary",
        className,
      )}
    >
      <MapZoomControlPlaceholder />
      {loading && (
        <div className="flex flex-1 items-center justify-center gap-3 py-20">
          <p className="text-sm font-mono">{loadingLabel}</p>
          <Spinner size="lg" decorative />
        </div>
      )}
    </div>
  );
}

MapPlaceholder.propTypes = {
  className: PropTypes.string,
  loading: PropTypes.bool,
  loadingLabel: PropTypes.string,
};
