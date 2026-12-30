import { memo } from "react";
import PropTypes from "prop-types";
import { Minus, Plus } from "lucide-react";
import { useMap } from "react-leaflet";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";

const stop = (e) => {
  e.stopPropagation();
};

/**
 * Compact monochrome top-left pill zoom control for Leaflet maps.
 * The inner pill carries `leaflet-control` so area-draw handlers ignore
 * pointer events on it, while the outer wrapper keeps absolute positioning
 * free from Leaflet's `.leaflet-control { position: relative; float: left }`.
 *
 * @param {{ className?: string }} props
 */
function MapZoomControl({ className = "" }) {
  const map = useMap();

  return (
    <div
      data-slot="map-zoom-control"
      className={cn("absolute top-2 left-2 z-[400]", className)}
      onMouseDown={stop}
      onDoubleClick={stop}
      onTouchStart={stop}
      onClick={stop}
    >
      <div className="leaflet-control !float-none !m-0 flex flex-col items-center rounded-pill surface-primary border border-secondary/30 p-0.5">
        <Button
          type="button"
          variant="ghost"
          surface="primary"
          size="iconSm"
          className="h-6 w-6 rounded-pill"
          aria-label="Zoom in"
          onClick={() => map?.zoomIn?.()}
        >
          <Plus size={13} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          surface="primary"
          size="iconSm"
          className="h-6 w-6 rounded-pill"
          aria-label="Zoom out"
          onClick={() => map?.zoomOut?.()}
        >
          <Minus size={13} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

MapZoomControl.propTypes = {
  className: PropTypes.string,
};

export default memo(MapZoomControl);
