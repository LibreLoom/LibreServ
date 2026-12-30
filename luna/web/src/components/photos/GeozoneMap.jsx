/* eslint-disable react-refresh/only-export-components -- map exports bbox helpers used by PhotosFilterSheet and tests */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

const DOT_PATH_OPTIONS = {
  color: "var(--color-primary)",
  fillColor: "var(--color-secondary)",
  fillOpacity: 1,
  weight: 1.5,
};

function FitPlaces({ points }) {
  const map = useMap();
  const lastKey = useRef("");
  useEffect(() => {
    if (!points.length) {
      if (lastKey.current === "empty") return;
      lastKey.current = "empty";
      map.setView([20, 0], 2);
      return;
    }
    if (points.length === 1) {
      const [only] = points;
      const key = `${only.lat},${only.lon}`;
      if (lastKey.current === key) return;
      lastKey.current = key;
      map.setView([only.lat, only.lon], 8);
      return;
    }
    let south = points[0].lat;
    let north = south;
    let west = points[0].lon;
    let east = west;
    for (const { lat, lon } of points) {
      if (lat < south) south = lat;
      if (lat > north) north = lat;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
    }
    const key = `${south},${west},${north},${east}`;
    if (lastKey.current === key) return;
    lastKey.current = key;
    map.fitBounds([[south, west], [north, east]], { padding: [24, 24], maxZoom: 10 });
  }, [map, points]);
  return null;
}

function FitBbox({ bbox }) {
  const map = useMap();
  const lastKey = useRef("");
  useEffect(() => {
    const bounds = bboxToBounds(bbox);
    if (!bounds) return;
    const key = bbox.join(",");
    if (lastKey.current === key) return;
    lastKey.current = key;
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

  // Keep the latest callback in a ref so the map and the draw overlay can keep
  // stable props while the filter sheet re-renders around them.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleAreaChange = useCallback((bbox) => {
    onChangeRef.current?.(bbox);
    setMode("pan");
  }, []);

  const dots = useMemo(
    () =>
      points.slice(0, 200).map((p) => (
        <CircleMarker
          key={p.key || `${p.lat},${p.lon}`}
          center={[p.lat, p.lon]}
          radius={4}
          pathOptions={DOT_PATH_OPTIONS}
        />
      )),
    [points],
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
        {dots}
        <MapAreaDraw
          active={mode === "draw"}
          value={value}
          onChange={handleAreaChange}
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
