/* eslint-disable react-refresh/only-export-components */
import { createContext, useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";

export const ThemeContext = createContext(undefined);

function getSystemTheme() {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/* color-scan: ignore-file theme color default definitions */
const DEFAULT_LIGHT_COLORS = {
  primary: "#ffffff",
  secondary: "#000000",
  accent: "#767676",
};

const DEFAULT_DARK_COLORS = {
  primary: "#000000",
  secondary: "#ffffff",
  accent: "#767676",
};

function isValidHexColor(color) {
  if (!color || typeof color !== "string") return false;
  return /^#[0-9A-Fa-f]{6}$/.test(color);
}

function sanitizeColors(colors, defaults) {
  return {
    primary: isValidHexColor(colors?.primary) ? colors.primary : defaults.primary,
    secondary: isValidHexColor(colors?.secondary) ? colors.secondary : defaults.secondary,
    accent: isValidHexColor(colors?.accent) ? colors.accent : defaults.accent,
  };
}

function getStoredValue(key, defaultValue) {
  try {
    const stored = localStorage.getItem(key);
    if (stored) return JSON.parse(stored);
  } catch {
    localStorage.removeItem(key);
  }
  return defaultValue;
}

/**
 * The palette actually painted in this mode: the custom colors with dark
 * mode's swap (or its own separate palette) applied, or the defaults.
 */
export function resolveColors(isDark, customColors, darkColors, useSeparateDarkColors) {
  if (customColors) {
    if (isDark && useSeparateDarkColors && darkColors) {
      return sanitizeColors(darkColors, DEFAULT_DARK_COLORS);
    }
    if (isDark) {
      return {
        primary: isValidHexColor(customColors.secondary) ? customColors.secondary : DEFAULT_DARK_COLORS.primary,
        secondary: isValidHexColor(customColors.primary) ? customColors.primary : DEFAULT_DARK_COLORS.secondary,
        accent: isValidHexColor(customColors.accent) ? customColors.accent : DEFAULT_DARK_COLORS.accent,
      };
    }
    return sanitizeColors(customColors, DEFAULT_LIGHT_COLORS);
  }
  return isDark ? DEFAULT_DARK_COLORS : DEFAULT_LIGHT_COLORS;
}

/**
 * The theme fade's timing, read once so neither the fade nor a theme change
 * has to ask the browser for a computed style. An app whose root also
 * transitions the palette variables (Luna and Sol both declare 1.5s) keeps
 * that longer timing for the scheme veil; the shared token is the floor.
 * @param {HTMLElement} root
 * @returns {{ duration: number, easing: string }}
 */
function readFadeTokens(root) {
  const style = getComputedStyle(root);
  // Computed transitionDuration lists one value per transitioned property.
  const transitionDurations = style.transitionDuration || "";
  const rootDuration = Math.max(
    0,
    ...transitionDurations.split(",").map((value) => cssTime(value, 0)),
  );
  return {
    duration: Math.max(cssTime(style.getPropertyValue("--m3-duration-theme"), 250), rootDuration),
    easing: style.getPropertyValue("--m3-easing-theme").trim() || "ease",
  };
}

/**
 * Write a scheme change with the root's slow variable transition held off, so
 * the palette is already final when the transition comes back. Otherwise the
 * root would keep interpolating `--primary` and `--secondary` underneath the
 * veil, and on an inversion those two swap through each other.
 * @param {HTMLElement} root
 * @param {() => void} apply
 */
function applyPaletteInstant(root, apply) {
  const previous = root.style.getPropertyValue("transition");
  const priority = root.style.getPropertyPriority("transition");
  root.style.setProperty("transition", "none");
  apply();
  // Force a style flush while the transition is off, so restoring it has no
  // old palette values to animate from.
  getComputedStyle(root).getPropertyValue("--primary");
  if (previous) root.style.setProperty("transition", previous, priority);
  else root.style.removeProperty("transition");
}

/**
 * The theme fade: paint the old page background over the new palette for one
 * composited fade. Interpolating the inherited palette variables on `html`
 * instead restyles every element on the page on every frame of the fade, which
 * is what stalled it.
 * @param {() => void} apply
 * @param {string} oldBackground
 * @param {{ duration: number, easing: string }} tokens
 */
function fadeThemeChange(apply, oldBackground, tokens) {
  const veil = document.createElement("div");
  veil.dataset.themeVeil = "";
  veil.setAttribute("aria-hidden", "true");
  veil.style.backgroundColor = oldBackground;
  document.body.appendChild(veil);
  // Environments without Web Animations (jsdom, very old browsers) swap at once.
  if (typeof veil.animate !== "function") {
    veil.remove();
    apply();
    return null;
  }
  // The palette swaps behind a full-viewport layer in the old page colour, so
  // the restyle happens under it and nothing animates per property.
  apply();
  try {
    const animation = veil.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: tokens.duration, easing: tokens.easing, fill: "forwards" },
    );
    // A stubbed or partial Animation (jsdom tests) has no finished promise.
    if (typeof animation?.finished?.catch === "function") {
      animation.finished.catch(() => {}).finally(() => veil.remove());
    } else {
      veil.remove();
    }
  } catch {
    veil.remove();
  }
  return veil;
}

/** A token value like "250ms" or "0.25s" in milliseconds. */
function cssTime(value, fallback) {
  const number = parseFloat(value);
  if (!Number.isFinite(number)) return fallback;
  return value.trim().endsWith("ms") ? number : number * 1000;
}

/**
 * A theme fade is colour only; reduced motion or a live colour edit makes the
 * swap instant.
 * @param {HTMLElement} root
 */
function canFadeTheme(root) {
  if (root.hasAttribute("data-no-theme-transition")) return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(() => {
    if (typeof window !== "undefined") {
      const stored = localStorage.getItem("theme");
      if (stored === "system" || stored === "dark" || stored === "light") return stored;
    }
    return "system";
  });

  const [use12HourTime, setUse12HourTime] = useState(() => getStoredValue("use12HourTime", false));

  const [systemTheme, setSystemTheme] = useState(() => getSystemTheme());

  const resolvedTheme = theme === "system" ? systemTheme : theme;

  const [customColors, setCustomColors] = useState(() =>
    getStoredValue("theme-colors", null)
  );

  const [darkColors, setDarkColors] = useState(() =>
    getStoredValue("theme-dark-colors", null)
  );

  const [useSeparateDarkColors, setUseSeparateDarkColors] = useState(() =>
    getStoredValue("theme-separate-dark", false)
  );

  const initializedRef = useRef(false);
  const veilRef = useRef(/** @type {HTMLElement | null} */ (null));
  const fadeTokensRef = useRef(
    /** @type {{ duration: number, easing: string } | null} */ (null),
  );
  const appliedRef = useRef(
    /** @type {null | { isDark: boolean, primary: string, secondary: string, accent: string }} */ (null),
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e) => setSystemTheme(e.matches ? "dark" : "light");
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const isDark = resolvedTheme === "dark";
    const target = resolveColors(isDark, customColors, darkColors, useSeparateDarkColors);

    // First paint is already the target palette, so it must not fade into it.
    // Every later change is one coordinated fade (see canFadeTheme).
    const applied = appliedRef.current;
    if (
      applied &&
      applied.isDark === isDark &&
      applied.primary === target.primary &&
      applied.secondary === target.secondary &&
      applied.accent === target.accent
    ) {
      // StrictMode runs this effect twice before the first paint; the palette
      // is already applied and must not be re-flagged as a change.
      return;
    }
    appliedRef.current = {
      isDark,
      primary: target.primary,
      secondary: target.secondary,
      accent: target.accent,
    };
    const first = !initializedRef.current;
    initializedRef.current = true;
    // A scheme change swaps the two palette roles, so fading the variables
    // themselves would drag every foreground through its own background. Fade
    // the old page colour over the final palette instead; preset and custom
    // colour picks keep the root's slow variable melt.
    const schemeChanged = !!applied && applied.isDark !== isDark;

    // The palette, written in one frame behind the veil.
    const applyPalette = () => {
      // Toggle .dark class for shadcn semantic tokens (instant, non-animated)
      root.classList.toggle("dark", isDark);
      root.style.colorScheme = isDark ? "dark" : "light";
      root.style.setProperty("--primary", target.primary);
      root.style.setProperty("--secondary", target.secondary);
      root.style.setProperty("--accent", target.accent);

      // Set shadcn semantic tokens inline (instant swap, not animated by @property)
      root.style.setProperty("--background", target.primary);
      root.style.setProperty("--foreground", target.secondary);
      root.style.setProperty("--card", target.secondary);
      root.style.setProperty("--card-foreground", target.primary);
      root.style.setProperty("--popover", target.secondary);
      root.style.setProperty("--popover-foreground", target.primary);
    };

    let noTransitionRaf = 0;
    let veil = null;
    const fadeTokens = fadeTokensRef.current || readFadeTokens(root);
    if (first) {
      // First paint is already the target palette, so it must not fade into it.
      applyPalette();
      fadeTokensRef.current = fadeTokens;
      root.dataset.noThemeTransition = "";
      noTransitionRaf = requestAnimationFrame(() => {
        noTransitionRaf = 0;
        delete root.dataset.noThemeTransition;
      });
    } else if (schemeChanged && canFadeTheme(root)) {
      // One coordinated change: a single full-viewport layer in the old page
      // colour fades out over the new palette. Nothing restyles per frame.
      veilRef.current?.remove();
      veil = fadeThemeChange(
        () => applyPaletteInstant(root, applyPalette),
        applied.primary,
        fadeTokens,
      );
      veilRef.current = veil;
    } else {
      applyPalette();
    }

    return () => {
      if (noTransitionRaf) {
        cancelAnimationFrame(noTransitionRaf);
        delete root.dataset.noThemeTransition;
      }
      if (veil) {
        veil.remove();
        if (veilRef.current === veil) veilRef.current = null;
      }
    };
  }, [resolvedTheme, customColors, darkColors, useSeparateDarkColors]);

  useEffect(() => {
    localStorage.setItem("theme", theme);
    if (customColors) {
      localStorage.setItem("theme-colors", JSON.stringify(customColors));
    } else {
      localStorage.removeItem("theme-colors");
    }

    if (darkColors && useSeparateDarkColors) {
      localStorage.setItem("theme-dark-colors", JSON.stringify(darkColors));
    } else {
      localStorage.removeItem("theme-dark-colors");
    }

    localStorage.setItem("theme-separate-dark", JSON.stringify(useSeparateDarkColors));
    localStorage.setItem("use12HourTime", JSON.stringify(use12HourTime));
  }, [theme, resolvedTheme, customColors, darkColors, useSeparateDarkColors, use12HourTime]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      if (prev === "system") return "light";
      if (prev === "light") return "dark";
      return "system";
    });
  }, []);

  const setColors = (colors) => {
    if (!colors) {
      setCustomColors(null);
      setDarkColors(null);
      return;
    }
    const sanitized = sanitizeColors(colors, resolvedTheme === "dark" ? DEFAULT_DARK_COLORS : DEFAULT_LIGHT_COLORS);
    setCustomColors(sanitized);
  };

  const setDarkModeColors = (colors) => {
    if (!colors) {
      setDarkColors(null);
      return;
    }
    const sanitized = sanitizeColors(colors, DEFAULT_DARK_COLORS);
    setDarkColors(sanitized);
  };

  const setUseSeparateDarkModeColors = (value) => {
    setUseSeparateDarkColors(Boolean(value));
  };

  const resetColors = () => {
    setCustomColors(null);
    setDarkColors(null);
    setUseSeparateDarkColors(false);
  };

  const setUse12Hour = useCallback((value) => {
    setUse12HourTime(Boolean(value));
  }, []);

  const currentColors = customColors || (resolvedTheme === "dark" ? DEFAULT_DARK_COLORS : DEFAULT_LIGHT_COLORS);
  const currentDarkColors = (useSeparateDarkColors && darkColors) ? darkColors : (useSeparateDarkColors ? DEFAULT_DARK_COLORS : null);

  return (
    <ThemeContext.Provider
      value={{
        theme,
        setTheme,
        toggleTheme,
        resolvedTheme,
        colors: currentColors,
        setColors,
        darkColors: currentDarkColors,
        setDarkColors: setDarkModeColors,
        useSeparateDarkColors,
        setUseSeparateDarkColors: setUseSeparateDarkModeColors,
        resetColors,
        isCustomTheme: !!customColors,
        use12HourTime,
        setUse12HourTime: setUse12Hour,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}
