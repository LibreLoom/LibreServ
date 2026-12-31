import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "../ui/button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card.jsx";
import { InlineError } from "../ui/inline-error.jsx";
import { ProgressBar } from "../ui/progress.jsx";
import { StepUpSent } from "../EmailConfirmAction.jsx";
import { startStepUp } from "../../lib/stepUp.js";

/**
 * Emailed-link step-up for viewing backups and making share links. No password.
 * @param {{ stepUp: { refresh: () => Promise<any> } }} props
 */
export function StepUpCard({ stepUp }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentTo, setSentTo] = useState("");

  async function send() {
    setError("");
    setBusy(true);
    try {
      const res = await startStepUp();
      if (res?.stepped_up) {
        await stepUp.refresh();
        return;
      }
      setSentTo(res?.email || "your email address");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    setSentTo("");
    setError("");
  }

  return (
    <Card data-testid="backups-step-up">
      <CardHeader>
        <CardTitle>Confirm it&apos;s you</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {sentTo ? (
          <StepUpSent sentTo={sentTo} onStartOver={startOver} />
        ) : (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-pill bg-secondary" aria-hidden="true">
                <ShieldCheck className="size-5" />
              </span>
              <div className="space-y-1">
                <p className="text-sm leading-relaxed">
                  We&apos;ll email a link to confirm this browser before showing backups.
                </p>
                <p className="text-sm leading-relaxed">
                  Open it in this browser within 10 minutes. The confirmation lasts 30 minutes.
                </p>
              </div>
            </div>
            {busy ? <ProgressBar label="Sending confirmation email" /> : null}
            {error ? <InlineError>{error}</InlineError> : null}
            <Button type="button" loading={busy} onClick={send}>
              Send confirmation email
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
