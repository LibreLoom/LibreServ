import { Moon, Sun } from "lucide-react";
import { Button } from "./ui/button.jsx";
import { useTheme } from "../context/ThemeContext.jsx";

/**
 * Theme switch shared by the signed-in shell and the standalone pages.
 * @param {{ className?: string, showLabel?: boolean, label?: string }} props
 */
export function ThemeToggle({ className = "", showLabel = false, label = "Toggle theme" }) {
  const { toggle } = useTheme();
  return (
    <Button
      type="button"
      variant="ghost"
      size={showLabel ? "sm" : "icon"}
      className={showLabel ? `w-full justify-start ${className}`.trim() : className}
      onClick={toggle}
      aria-label={showLabel ? undefined : label}
    >
      <Sun className="h-4 w-4 dark:hidden" aria-hidden="true" />
      <Moon className="hidden h-4 w-4 dark:block" aria-hidden="true" />
      {showLabel ? "Toggle theme" : null}
    </Button>
  );
}
