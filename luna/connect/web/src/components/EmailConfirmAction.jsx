import { useState } from "react";
import { MailCheck } from "lucide-react";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { Button } from "./ui/button.jsx";
import { InlineError } from "./ui/inline-error.jsx";
import { ProgressBar } from "./ui/progress.jsx";
import { startStepUp } from "../lib/stepUp.js";

/**
 * The waiting state after Connect emails a step-up link for this browser.
 * @param {{ sentTo: string, onStartOver: () => void, onCancel?: () => void, cancelLabel?: string }} props
 */
export function StepUpSent({ sentTo, onStartOver, onCancel, cancelLabel = "Cancel" }) {
  return (
    <div className="space-y-3" role="status">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-pill bg-success/20" aria-hidden="true">
          <MailCheck className="size-5 text-success" />
        </span>
        <div className="space-y-1">
          <p className="text-sm leading-relaxed">
            We sent a confirmation link to <InlinePill>{sentTo}</InlinePill>.
          </p>
          <p className="text-sm leading-relaxed">
            Open it in this browser. This page updates when you do.
          </p>
        </div>
      </div>
      <ProgressBar label="Waiting for email confirmation" />
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onStartOver}>
          Start over
        </Button>
        {onCancel ? (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {cancelLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Confirm this browser by email before a sensitive action. There is no
 * password: sending the link and opening it on the same browser grants the
 * step-up window, then the action button runs the request.
 * @param {{
 *   stepUp: { steppedUp: boolean, refresh?: () => Promise<any> },
 *   prompt: string,
 *   actionLabel: string,
 *   onAction: () => Promise<void> | void,
 *   icon?: import("react").ReactNode,
 *   variant?: "primary" | "destructive" | "outline" | "secondary" | "ghost",
 *   onCancel?: () => void,
 *   cancelLabel?: string,
 *   disabled?: boolean,
 * }} props
 */
export default function EmailConfirmAction({
  stepUp,
  prompt,
  actionLabel,
  onAction,
  icon,
  variant = "primary",
  onCancel,
  cancelLabel = "Cancel",
  disabled = false,
}) {
  const [busy, setBusy] = useState(false);
  const [acting, setActing] = useState(false);
  const [sentTo, setSentTo] = useState("");
  const [error, setError] = useState("");

  async function send(event) {
    event?.preventDefault();
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const res = await startStepUp();
      if (res?.stepped_up) {
        await stepUp?.refresh?.();
        return;
      }
      setSentTo(res?.email || "your email address");
    } catch (err) {
      setError(err.message || "Could not send the confirmation email. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function act() {
    if (acting || disabled) return;
    setError("");
    setActing(true);
    try {
      await onAction();
    } catch (err) {
      setError(err.message || "Could not finish that. Try again.");
    } finally {
      setActing(false);
    }
  }

  if (!stepUp?.steppedUp) {
    if (sentTo) {
      return (
        <div className="space-y-3">
          {error ? <InlineError>{error}</InlineError> : null}
          <StepUpSent
            sentTo={sentTo}
            onStartOver={() => {
              setSentTo("");
              setError("");
            }}
            onCancel={onCancel}
            cancelLabel={cancelLabel}
          />
        </div>
      );
    }
    return (
      <form className="space-y-3" onSubmit={send} aria-busy={busy}>
        <p className="text-sm leading-relaxed">{prompt}</p>
        {busy ? <ProgressBar label="Sending confirmation email" /> : null}
        {error ? <InlineError>{error}</InlineError> : null}
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button type="submit" loading={busy} disabled={disabled}>
            <MailCheck className="h-4 w-4" aria-hidden="true" />
            Send confirmation email
          </Button>
          {onCancel ? (
            <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
              {cancelLabel}
            </Button>
          ) : null}
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-3">
      {error ? <InlineError>{error}</InlineError> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button type="button" variant={variant} loading={acting} disabled={disabled} onClick={act}>
          {icon}
          {actionLabel}
        </Button>
        {onCancel ? (
          <Button type="button" variant="outline" disabled={acting} onClick={onCancel}>
            {cancelLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
