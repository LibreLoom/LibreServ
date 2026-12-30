import { memo } from "react";
import Card from "../../components/cards/Card.jsx";

/**
 * Search words for a setting, either a list or one string.
 * @param {string | string[] | undefined} keywords
 */
function keywordText(keywords) {
  if (Array.isArray(keywords)) return keywords.join(" ");
  return typeof keywords === "string" ? keywords : "";
}

/**
 * Standardized settings card. Cards on a settings page are first-paint
 * content, so they do not animate in. A card that appears later can pass
 * `late` through to `Card`.
 *
 * `keywords` adds everyday search words for the card without changing what it
 * shows. They are read by settings search from `data-settings-keywords`.
 *
 * @param {{ index?: number, keywords?: string | string[], [key: string]: any }} props
 */
function SettingsCard({ index: _index, keywords, ...props }) {
  const searchWords = keywordText(keywords).trim();
  return (
    // `overflow-hidden` stops collapsed card content (for example the grid-row
    // notification preferences section) from contributing ghost scroll
    // overflow.
    <div
      data-settings-item="card"
      data-settings-keywords={searchWords || undefined}
      className="overflow-hidden rounded-large-element"
    >
      <Card {...props} />
    </div>
  );
}

export default memo(SettingsCard);
