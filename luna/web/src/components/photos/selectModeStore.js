/**
 * Whether the photo grid is in select mode, held outside React props.
 *
 * Entering select mode used to change four props on every thumbnail, so a
 * page of 60 cells re-rendered its whole subtree (~72ms) just to show a
 * toolbar. The cells only need the answer inside their event handlers, so the
 * mode lives here and is read at event time; no cell re-renders when it
 * changes. React state still owns the mode (useMultiSelect); this is its
 * mirror for the cells.
 */
let selectMode = false;

export function getSelectMode() {
  return selectMode;
}

export function setSelectMode(next) {
  selectMode = next === true;
}

/** Reset for tests and for leaving the Photos page. */
export function resetSelectMode() {
  selectMode = false;
}
