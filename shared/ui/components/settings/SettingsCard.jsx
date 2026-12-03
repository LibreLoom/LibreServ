import { memo } from "react";
import Card from "../../components/cards/Card.jsx";

/**
 * Standardized settings card. Cards on a settings page are first-paint
 * content, so they do not animate in. A card that appears later can pass
 * `late` through to `Card`.
 *
 * @param {{ index?: number, [key: string]: any }} props
 */
function SettingsCard({ index: _index, ...props }) {
  return (
    // `overflow-hidden` stops collapsed card content (for example the grid-row
    // notification preferences section) from contributing ghost scroll
    // overflow.
    <div data-settings-item="card" className="overflow-hidden rounded-large-element">
      <Card {...props} />
    </div>
  );
}

export default memo(SettingsCard);
