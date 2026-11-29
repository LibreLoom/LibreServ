import { useEffect } from "react";
import { resolveColors } from "@libreloom/ui/context/ThemeContext.jsx";
import { useTheme } from "@libreloom/ui/hooks/useTheme.jsx";
import { applyFaviconColor } from "../lib/favicon.js";

/**
 * Paints the tab icon in the theme's secondary color: the text color of the
 * palette in use, following presets, custom palettes, and light/dark.
 */
export default function useFaviconColor() {
  const { resolvedTheme, colors, darkColors, useSeparateDarkColors, isCustomTheme } = useTheme();
  const { secondary } = resolveColors(
    resolvedTheme === "dark",
    isCustomTheme ? colors : null,
    darkColors,
    useSeparateDarkColors,
  );

  useEffect(() => {
    applyFaviconColor(secondary);
  }, [secondary]);
}
