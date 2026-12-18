import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { usePresence } from "@libreloom/ui/motion/usePresence.js";
import { M3_EXIT } from "@libreloom/ui/motion/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "./button.jsx";

/**
 * One confirmation surface for the admin console. Escape and the backdrop
 * close it; the confirm button says what it does and can show progress.
 *
 * @param {{
 *   open: boolean,
 *   title: string,
 *   description?: import("react").ReactNode,
 *   confirmLabel: string,
 *   cancelLabel?: string,
 *   variant?: "default"|"danger",
 *   loading?: boolean,
 *   onConfirm: () => void,
 *   onCancel: () => void,
 * }} props
 */
export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  variant = "default",
  loading = false,
  onConfirm,
  onCancel,
}) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef(null);
  const { present, state } = usePresence(open, { exit: M3_EXIT.dialog });
  const onCancelRef = useRef(onCancel);
  const loadingRef = useRef(loading);
  onCancelRef.current = onCancel;
  loadingRef.current = loading;

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape" && !loadingRef.current) onCancelRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useEffect(() => {
    if (!open || !present) return undefined;
    const previous = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open, present]);

  if (!present) return null;

  return createPortal(
    <div
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center p-4",
        state === "closed" && "pointer-events-none",
      )}
      data-testid="confirm-dialog-backdrop"
      data-state={state}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && state === "open" && !loading) onCancel();
      }}
    >
      <div
        aria-hidden="true"
        data-state={state}
        className="m-scrim pointer-events-none absolute inset-0 bg-foreground/50 dark:bg-background/70"
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-hidden={state === "closed" || undefined}
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        aria-busy={loading || undefined}
        inert={state === "closed" || undefined}
        tabIndex={-1}
        data-state={state}
        className={cn(
          "m-dialog relative z-10 w-full max-w-sm space-y-4 rounded-large-element border border-border bg-card p-6 text-card-foreground outline-none",
          state === "closed" && "pointer-events-none",
        )}
      >
        <h2 id={titleId} className="font-mono text-lg break-words">
          {title}
        </h2>
        {description ? (
          <p id={descriptionId} className="text-sm text-muted-foreground">
            {description}
          </p>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={loading} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={variant === "danger" ? "destructive" : "default"}
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
