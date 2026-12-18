/* eslint-disable react-refresh/only-export-components -- map exports bbox helpers used by PhotosFilterSheet and tests */
import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import {
  MapContainer,
  TileLayer,
  CircleMarker,
  useMap,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import MapAreaDraw, { bboxToBounds, boundsToBbox } from "./MapAreaDraw.jsx";
import GeozoneMapFrame from "./GeozoneMapFrame.jsx";
import MapZoomControl from "./MapZoomControl.jsx";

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
    <GeozoneMapFrame
      className={className}
      height={height}
      value={value}
      onChange={onChange}
      mode={mode}
      onModeChange={setMode}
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
    </GeozoneMapFrame>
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
