import { useCallback, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Crop, Hand, RotateCcw, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import MapAreaFields from "./MapAreaFields.jsx";
import MapPlaceholder from "./MapPlaceholder.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const MODE_OPTIONS = [
  { value: "pan", label: "Pan map", icon: Hand, title: "Drag to move around the map" },
  { value: "draw", label: "Draw area", icon: Crop, title: "Drag to select an area" },
];

/**
 * Chrome shared by the real GeozoneMap and its loading placeholder: mode
 * toolbar, map box, coordinate fields and clear/redraw actions. Keeping the
 * same structure in both states means the map can arrive without a layout
 * jump.
 *
 * @param {{
 *   value?: [number, number, number, number]|null,
 *   onChange?: (bbox: [number, number, number, number]|null) => void,
 *   className?: string,
 *   height?: string,
 *   mode: "pan"|"draw",
 *   onModeChange: (mode: "pan"|"draw") => void,
 *   children?: import("react").ReactNode,
 * }} props
 */
export default function GeozoneMapFrame({
  value = null,
  onChange,
  className = "",
  height = "16rem",
  mode,
  onModeChange,
  children,
}) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onModeChangeRef = useRef(onModeChange);
  onModeChangeRef.current = onModeChange;
  const handleModeChange = useCallback((v) => {
    onModeChangeRef.current?.(/** @type {"pan"|"draw"} */ (v));
  }, []);
  const handleFieldsChange = useCallback((bbox) => {
    onChangeRef.current?.(bbox);
    onModeChangeRef.current("pan");
  }, []);

  return (
    <div className={className} data-slot="geozone-map">
      {/* Mode toolbar */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          options={MODE_OPTIONS}
          value={mode}
          onChange={handleModeChange}
          surface="primary"
          aria-label="Map interaction mode"
        />
        <p className="text-xs">
          {mode === "draw"
            ? "Drag on the map to select an area"
            : "Drag to move around the map"}
        </p>
      </div>

      <div
        className="relative isolate overflow-hidden rounded-large-element border-2 border-secondary/30 surface-primary"
        style={{ height }}
      >
        {children || <MapPlaceholder className="h-full w-full" />}
      </div>

      <CollapsibleSection pill surface="primary" title="Set area with coordinates" className="mt-2">
        <MapAreaFields
          idPrefix="geozone-area"
          value={value}
          onChange={handleFieldsChange}
        />
      </CollapsibleSection>

      {value && (
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => {
              haptic("selection");
              onModeChange("draw");
            }}
          >
            <RotateCcw size={13} className="mr-1.5" aria-hidden="true" />
            Redraw
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            surface="primary"
            onClick={() => {
              haptic("light");
              onChange?.(null);
              onModeChange("draw");
            }}
          >
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Clear area
          </Button>
        </div>
      )}
    </div>
  );
}

GeozoneMapFrame.propTypes = {
  value: PropTypes.arrayOf(PropTypes.number),
  onChange: PropTypes.func,
  className: PropTypes.string,
  height: PropTypes.string,
  mode: PropTypes.oneOf(["pan", "draw"]).isRequired,
  onModeChange: PropTypes.func.isRequired,
  children: PropTypes.node,
};

/**
 * GeozoneMap without Leaflet: same toolbar, fields and actions, with a
 * placeholder in the map box.
 *
 * @param {{
 *   value?: [number, number, number, number]|null,
 *   onChange?: (bbox: [number, number, number, number]|null) => void,
 *   className?: string,
 *   height?: string,
 * }} props
 */
export function GeozoneMapPlaceholder({
  value = null,
  onChange,
  className = "",
  height = "16rem",
}) {
  const [mode, setMode] = useState(/** @type {"pan"|"draw"} */ (value ? "pan" : "draw"));
  return (
    <GeozoneMapFrame
      className={className}
      height={height}
      value={value}
      onChange={onChange}
      mode={mode}
      onModeChange={setMode}
    />
  );
}

GeozoneMapPlaceholder.propTypes = {
  value: PropTypes.arrayOf(PropTypes.number),
  onChange: PropTypes.func,
  className: PropTypes.string,
  height: PropTypes.string,
};
