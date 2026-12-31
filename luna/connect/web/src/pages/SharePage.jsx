import { useEffect, useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { ThemeToggle } from "../components/ThemeToggle.jsx";
import { Button } from "../components/ui/button.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { UnlockCard } from "../components/offsite/UnlockCard.jsx";
import { OffsiteBrowser } from "../components/offsite/OffsiteBrowser.jsx";
import { getShareInfo, shareSource } from "../lib/offsiteSource.js";
import { unlockBackups } from "../lib/offsiteUnlock.js";
import { formatWhen } from "../lib/offsiteTree.js";
import { tokenFromHash } from "../lib/shareLinks.js";

/**
 * Public page for a share link. The link alone opens nothing: the recovery phrase is always required.
 * Reached at /share#<token>, so the token never reaches the server in the URL.
 */
export default function SharePage() {
  const [token] = useState(() => tokenFromHash(window.location.hash));
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [unlocked, setUnlocked] = useState(null);

  useEffect(() => {
    if (!token) return undefined;
    let active = true;
    getShareInfo(token)
      .then((data) => {
        if (active) setInfo(data);
      })
      .catch((err) => {
        if (active) setLoadError(err.message);
      });
    return () => {
      active = false;
    };
  }, [token]);

  async function onUnlock(words) {
    const source = shareSource(token, info.luna_id);
    // requireLatest keeps the saved-access-list promise: a phrase with only an
    // older copy does not show that shared backup here.
    const res = await unlockBackups(source, words, { requireLatest: true });
    setUnlocked({ source, backups: res.backups });
  }

  let body;
  if (!token) {
    body = (
      <InlineError>
        This link is not complete. Ask the person who sent it to copy the whole link again.
      </InlineError>
    );
  } else if (loadError) {
    body = (
      <InlineError>{loadError}</InlineError>
    );
  } else if (!info) {
    body = <p className="text-sm text-muted-foreground" role="status">Checking the link...</p>;
  } else if (unlocked) {
    body = (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-large-element bg-secondary px-4 py-2">
          <span className="inline-flex items-center gap-2 text-sm">
            <LockOpen className="size-4" aria-hidden="true" />
            Viewing shared backups.
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => setUnlocked(null)}>
            <Lock className="size-4" aria-hidden="true" />
            Lock
          </Button>
        </div>
        <OffsiteBrowser source={unlocked.source} backups={unlocked.backups} />
      </div>
    );
  } else {
    const lunaName = info.luna_name || "their Luna";
    body = (
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-muted-foreground">
          {info.sent_by} shared backups from {lunaName}. The link stops working on {formatWhen(info.expires_at)}.
        </p>
        <UnlockCard
          testId="share-unlock"
          description="Your recovery phrase opens the backups you have access to, and your own private backups."
          onUnlock={onUnlock}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between gap-3 px-4">
          <div className="flex items-center gap-2.5">
            <img src="/favicon.svg" alt="" className="size-8 shrink-0 dark:hidden" width={32} height={32} />
            <img src="/favicon-dark.svg" alt="" className="hidden size-8 shrink-0 dark:block" width={32} height={32} />
            <span className="font-mono text-lg leading-none">Luna Connect</span>
          </div>
          <ThemeToggle />
        </div>
      </header>
      <div className="mx-auto max-w-3xl space-y-6 px-4 py-10">
        <h1 className="font-mono text-3xl leading-tight">Shared offsite backups</h1>
        {body}
      </div>
    </div>
  );
}
