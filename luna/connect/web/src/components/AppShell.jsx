import { useId, useState } from "react";
import { NavLink } from "react-router-dom";
import { Menu, X } from "lucide-react";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_EXIT } from "@libreloom/ui/motion/index.js";
import { Button } from "./ui/button.jsx";
import { Separator } from "./ui/separator.jsx";
import { cn } from "../lib/utils.js";

/**
 * Shared responsive app frame: a fixed sidebar on wide screens and a slide-in
 * drawer on narrow screens, so every page keeps the same navigation structure.
 *
 * @param {{
 *   brandLabel: string,
 *   brandSrc: string,
 *   navItems: Array<{ to: string, label: string, icon: import("react").ElementType, end?: boolean }>,
 *   footer?: import("react").ReactNode,
 *   children: import("react").ReactNode,
 *   maxWidth?: string,
 *   testId?: string,
 * }} props
 */
export function AppShell({ brandLabel, brandSrc, navItems, footer, children, maxWidth = "max-w-5xl", testId }) {
  const [open, setOpen] = useState(false);
  const drawer = usePresence(open, { exit: M3_EXIT.sheet });
  const sidebarId = useId();

  return (
    <div className="flex min-h-screen bg-background text-foreground" data-testid={testId}>
      {drawer.present ? (
        <button
          type="button"
          aria-label="Close navigation"
          aria-hidden={!open}
          tabIndex={open ? 0 : -1}
          data-state={drawer.state}
          className={cn(
            "m-scrim fixed inset-0 z-30 bg-foreground/40 lg:hidden",
            drawer.state === "closed" && "pointer-events-none",
          )}
          data-no-press-scale
          onClick={() => setOpen(false)}
        />
      ) : null}
      <aside
        id={sidebarId}
        data-state={open ? "open" : "closed"}
        className={cn(
          "m-panel-in fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] flex-col overflow-y-auto border-r border-border bg-card lg:w-64 lg:translate-x-0 lg:opacity-100 lg:pointer-events-auto",
          open
            ? "translate-x-0 opacity-100"
            : "-translate-x-full opacity-0 pointer-events-none",
        )}
      >
        <div className="flex h-16 shrink-0 items-center justify-between gap-2 px-5 lg:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src={brandSrc} alt="" className="size-8 shrink-0" width={32} height={32} />
            <span className="flex h-8 items-center font-mono text-lg leading-none">{brandLabel}</span>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="lg:hidden"
            aria-label="Close navigation"
            onClick={() => setOpen(false)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
        <Separator />
        <nav className="flex-1 space-y-1 p-3" aria-label="Main navigation">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end ?? item.to === "/"}
              onClick={() => setOpen(false)}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-pill px-4 py-2.5 font-mono text-sm transition-colors",
                  isActive
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                )
              }
            >
              <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {item.label}
            </NavLink>
          ))}
        </nav>
        {footer ? (
          <>
            <Separator />
            <div className="shrink-0 space-y-2 p-3">{footer}</div>
          </>
        ) : null}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col lg:ml-64">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-background px-4 lg:hidden">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Open navigation"
            aria-controls={sidebarId}
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </Button>
          <img src={brandSrc} alt="" className="size-7 shrink-0" width={28} height={28} />
        </header>
        <main className="flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          <div className={cn("mx-auto", maxWidth)}>{children}</div>
        </main>
      </div>
    </div>
  );
}
