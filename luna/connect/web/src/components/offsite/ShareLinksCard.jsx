import { useEffect, useId, useState } from "react";
import { Link2 } from "lucide-react";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Label } from "../ui/label.jsx";
import { Chip, ROW_CLASS, RowIcon } from "./Chip.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card.jsx";
import { InlineError } from "../ui/inline-error.jsx";
import { ProgressBar } from "../ui/progress.jsx";
import { createShareLink, listShareLinks, revokeShareLink, shareUrl } from "../../lib/shareLinks.js";
import { formatWhen } from "../../lib/offsiteTree.js";

/**
 * One Luna's share link: make it, copy it once, or turn it off. The link reaches
 * the Luna's encrypted backups; the recipient still needs a recovery phrase to
 * open anything. Making a new link turns the old one off.
 * @param {{ lunaId: string, purgeAfter?: number }} props
 */
export function ShareLinksCard({ lunaId, purgeAfter = 0 }) {
  const fieldId = useId();
  const [links, setLinks] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [link, setLink] = useState(null);
  const [copied, setCopied] = useState(false);
  const [confirmAction, setConfirmAction] = useState("");

  function load() {
    setError("");
    return listShareLinks()
      .then((all) => {
        setLinks(all.filter((item) => item.luna_id === lunaId));
        setConfirmAction("");
        setLoaded(true);
      })
      .catch((err) => {
        setError(err.message);
      });
  }

  useEffect(() => {
    let active = true;
    listShareLinks()
      .then((all) => {
        if (!active) return;
        setLinks(all.filter((item) => item.luna_id === lunaId));
        setConfirmAction("");
        setError("");
        setLoaded(true);
      })
      .catch((err) => {
        if (!active) return;
        setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [lunaId]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function makeLink() {
    setError("");
    setBusy(true);
    try {
      const res = await createShareLink(lunaId);
      setLink({ url: shareUrl(res.token), expiresAt: res.expires_at });
      setLinks([{ id: res.id, luna_id: lunaId, expires_at: res.expires_at, last_opened_at: 0 }]);
      setCopied(false);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    setError("");
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      setError("Could not copy the link. Select it and copy it yourself.");
    }
  }

  function done() {
    setLink(null);
    setCopied(false);
    setError("");
  }

  async function turnOff(id) {
    setError("");
    setBusyId(id);
    try {
      await revokeShareLink(id);
      setLinks((current) => current.filter((item) => item.id !== id));
      await load();
    } catch (err) {
      if (err?.status === 404) {
        // Already off elsewhere: clear the row instead of leaving a dead action.
        setLinks((current) => current.filter((item) => item.id !== id));
        await load();
      } else {
        setError(err.message);
      }
    } finally {
      setBusyId("");
    }
  }

  const active = links[0] || null;

  return (
    <Card data-testid="share-links-card">
      <CardHeader>
        <CardTitle>Share backups</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm leading-relaxed">
          {purgeAfter > 0 ? (
            <>
              Anyone with this link and the matching recovery phrase can open these backups. It stops after 7 days, or
              when the copies are deleted on {formatWhen(purgeAfter)}.
            </>
          ) : (
            <>
              Anyone with this link and the matching recovery phrase can open these backups. It stops after 7 days.
            </>
          )}
        </p>

        {link ? (
          <div className="rounded-large-element bg-secondary text-secondary-foreground px-4 py-4 space-y-3" data-testid="share-link-panel">
            <div className="space-y-2">
              <Label htmlFor={fieldId}>Share link</Label>
              <Input id={fieldId} readOnly value={link.url} className="bg-card" onFocus={(e) => e.target.select()} />
            </div>
            <p className="text-sm text-muted-foreground leading-relaxed">
              This link turns off {formatWhen(link.expiresAt)}. It is shown only once, so copy it now.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={copy} aria-live="polite">
                {copied ? "Copied" : "Copy link"}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={done}>
                Done
              </Button>
            </div>
          </div>
        ) : active ? (
          <div className="space-y-3">
            <ul className="space-y-3">
              <li className={ROW_CLASS}>
                <div className="flex min-w-0 items-center gap-3">
                  <RowIcon icon={Link2} />
                  <div className="min-w-0 space-y-1.5">
                    <p className="font-mono text-base">Share link</p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Chip>Turns off {formatWhen(active.expires_at)}</Chip>
                      <Chip>{active.last_opened_at ? `Last opened ${formatWhen(active.last_opened_at)}` : "Not opened yet"}</Chip>
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  loading={busyId === active.id}
                  onClick={() => setConfirmAction("off")}
                >
                  Turn off
                </Button>
              </li>
            </ul>
            {confirmAction ? (
              <div
                className={`space-y-3 rounded-large-element border px-4 py-4 ${
                  confirmAction === "off"
                    ? "border-error/30 bg-error/10"
                    : "border-warning/30 bg-warning/20"
                }`}
              >
                <p className="text-sm leading-relaxed">
                  {confirmAction === "off"
                    ? "Turn off this link? Anyone using it loses access now."
                    : "Make a new link? Anyone using the old one loses access now."}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant={confirmAction === "off" ? "destructive" : "default"}
                    size="sm"
                    loading={confirmAction === "off" ? busyId === active.id : busy}
                    onClick={async () => {
                      if (confirmAction === "off") await turnOff(active.id);
                      else await makeLink();
                      setConfirmAction("");
                    }}
                  >
                    {confirmAction === "off" ? "Turn off link" : "Make new link"}
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => setConfirmAction("")}>
                    Keep the link
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Button type="button" variant="outline" size="sm" loading={busy} onClick={() => setConfirmAction("new")}>
                  Make a new link
                </Button>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  Making a new link turns off the old one.
                </p>
              </div>
            )}
          </div>
        ) : loaded ? (
          <Button type="button" variant="outline" size="sm" loading={busy} onClick={makeLink}>
            Make a link
          </Button>
        ) : !error ? (
          <div className="space-y-2" role="status">
            <p className="text-sm text-muted-foreground">Loading share links…</p>
            <ProgressBar label="Loading share links" />
          </div>
        ) : null}

        {error ? (
          <InlineError>{error}</InlineError>
        ) : null}
      </CardContent>
    </Card>
  );
}
