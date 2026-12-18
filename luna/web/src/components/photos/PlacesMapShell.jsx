import PropTypes from "prop-types";
import { Pencil } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import MapPlaceholder from "./MapPlaceholder.jsx";

/**
 * Map-shaped shell for the Places page. It keeps the card, the corner draw
 * pill and the map box in place while Leaflet or the places request loads,
 * so the real map replaces it without moving the chrome.
 *
 * @param {{ loading?: boolean, decorative?: boolean }} props
 */
export default function PlacesMapShell({ loading = false, decorative = false }) {
  return (
    <Card
      noHeightAnim
      padding={false}
      aria-hidden={decorative ? "true" : undefined}
      className="@container relative isolate flex min-h-0 flex-1 flex-col overflow-hidden border-2 border-secondary/30"
    >
      <div className="absolute top-3 right-3 z-[1000] flex max-w-[calc(100%-1.5rem)] items-center overflow-hidden rounded-pill surface-secondary ring-2 ring-accent">
        <button
          type="button"
          disabled
          aria-label="Draw a custom area"
          title="Draw a custom area"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-pill"
        >
          <Pencil size={16} aria-hidden="true" />
        </button>
      </div>
      <MapPlaceholder loading={loading} loadingLabel="Loading places…" />
    </Card>
  );
}

PlacesMapShell.propTypes = {
  loading: PropTypes.bool,
  decorative: PropTypes.bool,
};
