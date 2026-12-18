import { useId, useState } from "react";
import { MailCheck, ShieldCheck } from "lucide-react";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { Button } from "../ui/button.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card.jsx";
import { Input } from "../ui/input.jsx";
import { Label } from "../ui/label.jsx";
import { InlineError } from "../ui/inline-error.jsx";
import { ProgressBar } from "../ui/progress.jsx";
import { startStepUp } from "../../lib/stepUp.js";

/**
 * Password plus emailed-link step-up for viewing backups and making share links.
 * @param {{ stepUp: { refresh: () => Promise<any> } }} props
 */
export function StepUpCard({ stepUp }) {
  const passwordId = useId();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentTo, setSentTo] = useState("");

  async function submit(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await startStepUp(password);
      setPassword("");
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
    setPassword("");
  }

  return (
    <Card data-testid="backups-step-up">
      <CardHeader>
        <CardTitle>Confirm it&apos;s you</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {sentTo ? (
          <div className="space-y-4" role="status">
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
            <Button type="button" variant="outline" size="sm" onClick={startOver}>
              Start over
            </Button>
          </div>
        ) : (
          <form className="space-y-3" onSubmit={submit}>
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-pill bg-secondary" aria-hidden="true">
                <ShieldCheck className="size-5" />
              </span>
              <div className="space-y-1">
                <p className="text-sm leading-relaxed">
                  Enter your Luna Connect password to view and share backups.
                </p>
                <p className="text-sm leading-relaxed">
                  We&apos;ll email a link that confirms this browser for 30 minutes; open the link within 10 minutes.
                </p>
              </div>
            </div>
            <div>
              <Label htmlFor={passwordId}>Luna Connect password</Label>
              <Input
                id={passwordId}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                disabled={busy}
              />
            </div>
            {busy ? <ProgressBar label="Sending confirmation email" /> : null}
            <Button type="submit" loading={busy} disabled={!password}>
              Send confirmation email
            </Button>
          </form>
        )}
        {error ? (
          <InlineError>{error}</InlineError>
        ) : null}
      </CardContent>
    </Card>
  );
}
