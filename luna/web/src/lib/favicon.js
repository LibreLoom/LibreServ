// The Luna mark, painted in the theme's secondary (text) color. The tab icon
// is an inline SVG data URL so a custom palette shows in the tab too, not just
// the two default light/dark files in public/.
const RING =
  "M88.00 44.74 L88.00 99.70 A48 48 0 0 0 136.00 147.70 L197.11 147.70 A3.0 3.0 0 0 1 199.90 151.81 A86.0 86.0 0 1 1 83.73 42.02 A3.0 3.0 0 0 1 88.00 44.74Z";
const DOT = { cx: 136, cy: 99.7, r: 30 };

/** The mark as an SVG document, with every filled shape in `color`. */
export function faviconSvg(color) {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="30 30 180 180" fill="none">'
    + `<path d="${RING}" fill="${color}"/>`
    + `<circle cx="${DOT.cx}" cy="${DOT.cy}" r="${DOT.r}" fill="${color}"/>`
    + "</svg>"
  );
}

/** A favicon `<link>` href for the mark in `color`. */
export function faviconHref(color) {
  return `data:image/svg+xml,${encodeURIComponent(faviconSvg(color))}`;
}

/** Paints the tab icon in `color`; leaves it alone when there is no icon. */
export function applyFaviconColor(color) {
  const link = document.getElementById("favicon");
  if (!link || !color) return;
  const href = faviconHref(color);
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}
