// Page menus stop above the fixed navbar. Modal controls already sit above
// the whole page, and the mobile navigation opens in its own dialog.
export function menuPlacement(trigger, rect, height, viewTop, viewBottom) {
  if (!trigger.closest('dialog, [aria-modal="true"]')) {
    const bar = document.querySelector("[data-fixed-navbar]")?.getBoundingClientRect();
    if (bar?.height) viewBottom = Math.min(viewBottom, bar.top);
  }

  // Leave 4px by the trigger and 8px at the viewport or navbar edge.
  const below = viewBottom - rect.bottom - 12;
  const above = rect.top - viewTop - 12;
  const flip = height > below && above > below;
  const room = Math.max(0, flip ? above : below);
  const top = flip ? rect.top - 4 - Math.min(height, room) : rect.bottom + 4;
  return { top, room, origin: flip ? "bottom center" : "top center" };
}
