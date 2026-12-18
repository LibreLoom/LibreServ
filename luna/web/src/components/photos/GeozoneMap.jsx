/* eslint-disable react-refresh/only-export-components -- map exports bbox helpers used by PhotosFilterSheet and tests */
import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { Crop, Hand, RotateCcw, X } from "lucide-react";
import {
  MapContainer,
  TileLayer,
  CircleMarker,
  useMap,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CollapsibleSection from "@libreloom/ui/components/common/CollapsibleSection.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import MapAreaDraw, { bboxToBounds, boundsToBbox } from "./MapAreaDraw.jsx";
import MapAreaFields from "./MapAreaFields.jsx";
import MapZoomControl from "./MapZoomControl.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

export { bboxToBounds, boundsToBbox };

function FitPlaces({ points }) {
  const map = useMap();
  useEffect(() => {
    if (!points.length) {
      map.setView([20, 0], 2);
      return;
    }
    if (points.length === 1) {
      map.setView([points[0].lat, points[0].lon], 8);
      return;
    }
    let south = points[0].lat;
    let north = south;
    let west = points[0].lon;
    let east = west;
    for (const { lat, lon } of points) {
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
    }
    map.fitBounds([[south, west], [north, east]], { padding: [24, 24], maxZoom: 10 });
  }, [map, points]);
  return null;
}

function FitBbox({ bbox }) {
  const map = useMap();
  useEffect(() => {
    const bounds = bboxToBounds(bbox);
    if (!bounds) return;
    map.fitBounds(bounds, { padding: [28, 28], maxZoom: 12 });
  }, [map, bbox]);
  return null;
}

/**
 * Leaflet map for drawing a geographic filter zone (bounding box).
 * Supports both mouse and mobile touch drag drawing.
 *
 * @param {{
 *   places?: Array<{ lat: number, lon: number, key?: string, label?: string }>,
 *   value?: [number, number, number, number]|null,
 *   onChange?: (bbox: [number, number, number, number]|null) => void,
 *   className?: string,
 *   height?: string,
 * }} props
 */
export default function GeozoneMap({
  places = [],
  value = null,
  onChange,
  className = "",
  height = "16rem",
}) {
  const [mode, setMode] = useState(/** @type {"pan"|"draw"} */ (value ? "pan" : "draw"));

  const points = useMemo(
    () =>
      (places || []).filter(
        (p) => Number.isFinite(p.lat) && Number.isFinite(p.lon),
      ),
    [places],
  );

  return (
    <div className={className} data-slot="geozone-map">
      {/* Mode toolbar */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          options={[
            { value: "pan", label: "Pan map", icon: Hand, title: "Drag to move around the map" },
            { value: "draw", label: "Draw area", icon: Crop, title: "Drag to select an area" },
          ]}
          value={mode}
          onChange={(v) => setMode(/** @type {"pan"|"draw"} */ (v))}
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
        className="isolate overflow-hidden rounded-large-element border-2 border-secondary/30 surface-primary"
        style={{ height }}
      >
        <MapContainer
          center={[20, 0]}
          zoom={2}
          className="luna-map h-full w-full"
          scrollWheelZoom
          zoomControl={false}
          attributionControl={false}
        >
          <TileLayer
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            referrerPolicy="strict-origin-when-cross-origin"
            // No tile fade-in: Leaflet's fade rewrites opacity on every loading
            // tile each frame for 200ms, which restyles this map while you drag.
            {.../** @type {any} */ ({ fadeAnimation: false })}
          />
          <MapZoomControl />
          {!value && <FitPlaces points={points} />}
          {value && <FitBbox bbox={value} />}
          {points.slice(0, 200).map((p) => (
            <CircleMarker
              key={p.key || `${p.lat},${p.lon}`}
              center={[p.lat, p.lon]}
              radius={4}
              pathOptions={{
                color: "var(--color-primary)",
                fillColor: "var(--color-secondary)",
                fillOpacity: 1,
                weight: 1.5,
              }}
            />
          ))}
          <MapAreaDraw
            active={mode === "draw"}
            value={value}
            onChange={(bbox) => {
              onChange?.(bbox);
              setMode("pan");
            }}
          />
        </MapContainer>
      </div>

      <CollapsibleSection pill surface="primary" title="Set area with coordinates" className="mt-2">
        <MapAreaFields
          idPrefix="geozone-area"
          value={value}
          onChange={(bbox) => {
            onChange?.(bbox);
            setMode("pan");
          }}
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
              setMode("draw");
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
              setMode("draw");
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

GeozoneMap.propTypes = {
  places: PropTypes.arrayOf(
    PropTypes.shape({
      lat: PropTypes.number.isRequired,
      lon: PropTypes.number.isRequired,
      key: PropTypes.string,
      label: PropTypes.string,
    }),
  ),
  value: PropTypes.arrayOf(PropTypes.number),
  onChange: PropTypes.func,
  className: PropTypes.string,
  height: PropTypes.string,
};
