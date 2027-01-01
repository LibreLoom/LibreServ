/**
 * Plain-language hover explanations for camera EXIF numbers shown in Photos.
 */

/**
 * Plain-language explanation for an EXIF ISO number.
 * @param {number} iso
 */
export function explainIso(iso) {
  if (iso < 100) {
    return "Very low sensitivity to light, used in bright sun or long exposures with almost no grain. Normal daylight ISO is 100 to 200.";
  }
  if (iso <= 200) {
    return "Normal daylight sensitivity to light, with very little grain. Higher ISO numbers brighten dim scenes but add more grain.";
  }
  if (iso <= 400) {
    return "Slightly raised sensitivity to light for shade, offsitey weather, or bright rooms, with very little grain. Normal daylight ISO is 100 to 200.";
  }
  if (iso <= 800) {
    return "Moderate sensitivity to light, common indoors or at dusk, with faint grain in shadows. Normal daylight ISO is 100 to 200.";
  }
  if (iso <= 1600) {
    return "Moderately high sensitivity to light for dim rooms or evening shots, where grain starts to show. Normal daylight ISO is 100 to 200.";
  }
  if (iso <= 3200) {
    return "High sensitivity to light for low light or night shots, so grain is usually noticeable. Normal daylight ISO is 100 to 200.";
  }
  return "Very high sensitivity to light for dark scenes, with noticeable grain or softer detail. Normal daylight ISO is 100 to 200.";
}

/**
 * Approximate zoom multiple relative to a 24 mm (1x) full-size camera lens.
 * @param {number} focalMm
 */
function formatZoom(focalMm) {
  const ratio = focalMm / 24;
  if (ratio < 2) {
    const rounded = Math.round(ratio * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}x`;
  }
  if (ratio < 4) {
    const rounded = Math.round(ratio * 2) / 2;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}x`;
  }
  return `${Math.round(ratio)}x`;
}

/**
 * Plain-language explanation for an EXIF lens focal length in mm.
 * EXIF FocalLength does not include sensor size, so small values from phones
 * are described without converting them to a misleading sub-1x zoom ratio.
 * @param {number} focalMm
 */
export function explainFocalMm(focalMm) {
  if (focalMm < 12) {
    return "Lens focal length, where smaller numbers show a wider view. Numbers this small usually come from phones or small sensors, so they often look like 1x or ultra-wide.";
  }
  const zoom = formatZoom(focalMm);
  const comparison =
    zoom === "1x"
      ? "about 1x zoom on a full-size camera sensor."
      : `about ${zoom} zoom compared to a 1x view (24 mm on a full-size camera sensor).`;
  if (focalMm < 22) {
    return `Ultra-wide lens, ${comparison} Smaller sensors, including phones, zoom in further.`;
  }
  if (focalMm < 30) {
    return `Standard wide lens, ${comparison} Smaller sensors zoom in further.`;
  }
  if (focalMm < 60) {
    return `Everyday lens, ${comparison} Smaller sensors zoom in further.`;
  }
  if (focalMm < 150) {
    return `Zoomed-in lens, ${comparison} Smaller sensors zoom in further.`;
  }
  return `Strongly zoomed-in lens, ${comparison} Smaller sensors zoom in further.`;
}
