import { Fragment } from "react";
import { Info, TriangleAlert, X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { noticeCopy } from "../../lib/notices.js";

/**
 * A notice's title: plain text stays text, `{ name }` wears a pill.
 * @param {{ segments: Array<string | { name: string }> }} props
 */
function Title({ segments }) {
  return (
    <p className="font-mono text-base">
      {segments.map((segment, i) =>
        typeof segment === "string" ? (
          <Fragment key={i}>{segment}</Fragment>
        ) : (
          <InlinePill key={i}>{segment.name}</InlinePill>
        ),
      )}
    </p>
  );
}

/**
 * One-time notices: things that happened once, about a drive this person can
 * see. Presentational only — the page owns the query and the dismiss call.
 * Rows look like "Needs you" rows on purpose; the difference is that a notice
 * reports something that already happened rather than asking for a fix.
 *
 * @param {{
 *   notices?: Array<{ id: string, kind: string, drive_label: string, data?: any }>,
 *   onDismiss: (notice: { id: string }) => void,
 * }} props
 */
export default function NoticesCard({ notices, onDismiss }) {
  const rows = (notices ?? [])
    .map((notice) => ({ notice, copy: noticeCopy(notice) }))
    .filter(({ copy }) => copy);
  if (rows.length === 0) return null;

  return (
    <section aria-label="Notices">
      <Card title="Notices" noHeightAnim={false}>
        <ul className="flex flex-col">
          {rows.map(({ notice, copy }, index) => {
            const Icon = copy.tone === "problem" ? TriangleAlert : Info;
            return (
              <li key={notice.id} data-tone={copy.tone}>
                <div className={index > 0 ? "pt-3" : undefined}>
                  <div className="surface-primary rounded-large-element p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 items-start gap-3">
                      <Icon
                        size={ICON_SIZE.lg}
                        className={cn(
                          "mt-0.5 shrink-0",
                          copy.tone === "problem" ? "text-error" : "text-info",
                        )}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 space-y-1">
                        <Title segments={copy.title} />
                        <p className="text-xs">{copy.detail}</p>
                      </div>
                    </div>
                    <div className="shrink-0">
                      <Button
                        size="sm"
                        variant="outline"
                        surface="primary"
                        onClick={() => onDismiss?.(notice)}
                      >
                        <X size={ICON_SIZE.sm} aria-hidden="true" />
                        Dismiss
                      </Button>
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}
