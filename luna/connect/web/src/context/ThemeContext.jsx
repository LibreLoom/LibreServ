import { createContext, useContext, useEffect, useState, useCallback } from "react";

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(() => {
    return localStorage.getItem("luna-connect-theme") || "system";
  });

  const applyTheme = useCallback((t) => {
    const prefersDark = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-color-scheme:dark)").matches;
    const isDark = t === "dark" || (t === "system" && prefersDark);
    document.documentElement.classList.toggle("dark", isDark);
    const favicon = /** @type {HTMLLinkElement | null} */ (document.getElementById("favicon"));
    if (favicon) {
      favicon.href = isDark ? "/favicon-dark.svg" : "/favicon.svg";
    }
  }, []);

  useEffect(() => {
    applyTheme(theme);
    localStorage.setItem("luna-connect-theme", theme);
  }, [theme, applyTheme]);

  const toggle = useCallback(() => {
    setTheme((prev) => {
      const prefersDark = typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-color-scheme:dark)").matches;
      const isDark = prev === "dark" || (prev === "system" && prefersDark);
      return isDark ? "light" : "dark";
    });
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggle }}>
      {children}
    </ThemeContext.Provider>
  );
}

const FALLBACK_THEME = { theme: "system", setTheme: () => {}, toggle: () => {} };

export function useTheme() {
  return useContext(ThemeContext) || FALLBACK_THEME;
}
