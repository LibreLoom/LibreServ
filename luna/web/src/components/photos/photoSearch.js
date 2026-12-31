// Why a search result photo matched, shared by the tile and the timeline.
export const PHOTO_MATCH_LABELS = {
  name: "Matched by name",
  person: "Person",
  content: "Text in photo",
  meaning: "Matched by meaning",
  photo: "What the photo shows",
  filter: "Matched by place, date, or filters",
};

export const PHOTO_MATCH_ORDER = ["name", "person", "content", "meaning", "photo", "filter"];

/** @param {string|undefined|null} match */
export function photoMatchLabel(match) {
  return (match && PHOTO_MATCH_LABELS[match]) || "";
}
