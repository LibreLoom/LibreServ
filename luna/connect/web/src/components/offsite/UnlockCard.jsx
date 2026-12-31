import { useId, useState } from "react";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { Button } from "../ui/button.jsx";
import { Lock } from "lucide-react";
import { Label } from "../ui/label.jsx";
import { ProgressBar } from "../ui/progress.jsx";
import { Textarea } from "../ui/textarea.jsx";
import { InlineError } from "../ui/inline-error.jsx";
import { CONNECT_HOST, PHISHING_LINE } from "../../lib/connectHost.js";

/**
 * Recovery phrase prompt. onUnlock(words) resolves when it worked, or rejects with an Error whose message is shown.
 * @param {{ title?: string, description?: string, onUnlock: (words: string) => Promise<void>, testId?: string }} props
 */
export function UnlockCard({ title = "Your backups are locked", description, onUnlock, testId = "offsite-unlock" }) {
  const fieldId = useId();
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setError("");
    setBusy(true);
    try {
      await onUnlock(words);
    } catch (err) {
      setError(err.message);
    } finally {
      setWords("");
      setBusy(false);
    }
  }

  const [phishingBefore, phishingAfter] = PHISHING_LINE.split(CONNECT_HOST);

  return (
    <div data-testid={testId} className="space-y-4 rounded-large-element bg-secondary p-5 text-secondary-foreground">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-pill bg-card" aria-hidden="true">
          <Lock className="size-4" />
        </span>
        <div className="space-y-1">
          <h4 className="font-mono text-lg">{title}</h4>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {description || "Your backups are encrypted on Luna. One recovery phrase opens every backup you can access."}
          </p>
          <p className="text-sm leading-relaxed text-muted-foreground">
            The phrase stays in this browser. It is never sent to Luna Connect.
          </p>
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor={fieldId}>Recovery phrase</Label>
        <Textarea
          id={fieldId}
          rows={3}
          value={words}
          onChange={(e) => setWords(e.target.value)}
          placeholder="Your recovery phrase, with spaces between the words"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="border-transparent bg-card text-foreground"
          disabled={busy}
        />
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">
        {phishingBefore}
        <InlinePill>{CONNECT_HOST}</InlinePill>
        {phishingAfter}
      </p>
      {busy ? <ProgressBar label="Unlocking backups" /> : null}
      {error ? <InlineError>{error}</InlineError> : null}
      <Button variant="default" loading={busy} disabled={!words.trim()} onClick={submit}>
        Unlock backups
      </Button>
    </div>
  );
}
