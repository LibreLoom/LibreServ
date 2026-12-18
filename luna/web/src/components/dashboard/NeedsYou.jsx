import { Fragment, memo, useId, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, ChevronDown, ChevronUp, Info, TriangleAlert } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import PathText from "@libreloom/ui/components/common/PathText.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { useSpringExpand } from "@libreloom/ui/hooks/useSpringExpand.js";

/**
 * One thing that needs the person's attention. `title` is a list of segments: a string is plain
 * text, `{ name }` wears an InlinePill. An item has `action.href` (a link button), `action.intent`
 * (a button the page handles), or no action.
 *
 * @typedef {{
 *   id: string,
 *   rank: number,
 *   tone: "problem" | "warning" | "info",
 *   title: Array<string | { name: string }>,
 *   detail?: string | Array<string | { name: string }>,
 *   hint?: string,
 *   action?: { label: string, ariaLabel?: string, href?: string, state?: any, intent?: "open-backup" | "check-phrase", payload?: any },
 * }} NeedsYouItem
 */

/** Rows shown before the rest fold behind "Show N more". Items arrive most urgent first. */
const VISIBLE_LIMIT = 5;

/**
 * A row's title: plain text segments stay text, `{ name }` segments wear a pill.
 *
 * @param {{ segments: NeedsYouItem["title"], hint?: string }} props
 */
function Title({ segments, hint }) {
  return (
    <p className="font-mono text-base">
      {segments.map((segment, i) =>
        typeof segment === "string" ? (
          <Fragment key={i}>{segment}</Fragment>
        ) : (
          <InlinePill key={i}>{segment.name}</InlinePill>
        ),
      )}
      {hint && (
        <>
          {" "}
          <InfoHint content={hint} surface="primary" />
        </>
      )}
    </p>
  );
}

/**
 * The row's detail: a sentence, or segments where names wear a pill.
 *
 * @param {{ detail: NonNullable<NeedsYouItem["detail"]> }} props
 */
function Detail({ detail }) {
  return (
    <p className="text-xs">
      {typeof detail === "string"
        ? <PathText text={detail} />
        : detail.map((segment, i) =>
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
 * The row's single button. A link when the fix lives on another page, a plain button when the
 * page handles it (a picker or a sheet). The row is a surface-primary panel, so the button
 * names that as its backdrop.
 *
 * @param {{ item: NeedsYouItem, onAction: (item: NeedsYouItem) => void }} props
 */
function RowAction({ item, onAction }) {
  const action = item.action;
  if (!action) return null;
  if (action.href) {
    return (
      <Button size="sm" variant="outline" surface="primary" asChild>
        <Link to={action.href} state={action.state} aria-label={action.ariaLabel}>
          {action.label}
          <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
        </Link>
      </Button>
    );
  }
  if (action.intent) {
    return (
      <Button
        size="sm"
        variant="outline"
        surface="primary"
        onClick={() => onAction?.(item)}
        aria-label={action.ariaLabel}
      >
        {action.label}
        <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
      </Button>
    );
  }
  return null;
}

/**
 * One row. Memoized: the fold toggles on the group below it, so a row already
 * on screen must not be rebuilt for it. Without this, "Show N more" re-renders
 * every row's tree, and that commit is what the first frame of the resize has
 * to spend its budget on.
 *
 * @param {{ item: NeedsYouItem, index: number, folded: boolean, onAction: (item: NeedsYouItem) => void }} props
 */
/** @type {import("react").NamedExoticComponent<{ item: any, index: number, folded: boolean, onAction: (item: any) => void }>} */
const NeedsYouRow = memo(function NeedsYouRow({ item, index, folded, onAction }) {
  const Icon = item.tone === "info" ? Info : TriangleAlert;
  const iconTone =
    item.tone === "problem" ? "text-error" : item.tone === "warning" ? "text-warning" : "text-info";
  const { outerRef, innerRef } = useSpringExpand(!folded);
  return (
    <li
      ref={outerRef}
      data-tone={item.tone}
      aria-hidden={folded || undefined}
      inert={folded || undefined}
      className={cn("m-fade overflow-clip", folded && "opacity-0")}
      data-open={folded ? "false" : "true"}
    >
      <div ref={innerRef} className="min-h-0 overflow-clip">
        <div className={index > 0 ? "pt-3" : undefined}>
          <div className="surface-primary rounded-large-element p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <Icon
                size={ICON_SIZE.lg}
                className={cn("mt-0.5 shrink-0", iconTone)}
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-1">
                <Title segments={item.title} hint={item.hint} />
                {item.detail && <Detail detail={item.detail} />}
              </div>
            </div>
            {item.action && (
              <div className="shrink-0">
                <RowAction item={item} onAction={onAction} />
              </div>
            )}
          </div>
        </div>
      </div>
    </li>
  );
});

/**
 * The dashboard's "Needs you" zone: a card of compact rows, most urgent first, each with a tone
 * icon, a title, an optional detail sentence and at most one button. Shows nothing when there
 * is nothing to do. Presentational only: the page decides what the items are and what the
 * intent buttons open.
 *
 * @param {{
 *   items?: NeedsYouItem[],
 *   onAction: (item: NeedsYouItem) => void,
 * }} props
 */
export default function NeedsYou({ items, onAction }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();

  if (!items || items.length === 0) return null;

  const hiddenCount = Math.max(0, items.length - VISIBLE_LIMIT);

  return (
    <section aria-label="Needs you">
      <Card title="Needs you" noHeightAnim={false}>
        {/* Row spacing is padding INSIDE each row's clipped body, not a gap on
            the list: a folded row then contributes exactly zero height, so the
            card grows and shrinks through it instead of jumping. Top padding
            (not bottom) keeps the card from gaining a trailing gap. */}
        <ul id={listId} className="flex flex-col">
          {items.map((item, index) => (
            // Rows past the fold stay mounted so the card can animate through
            // them. A folded row is inert and aria-hidden, so it is out of the
            // tab order and out of the list a screen reader hears until
            // "Show N more" reveals it.
            <NeedsYouRow
              key={item.id}
              item={item}
              index={index}
              folded={!expanded && index >= VISIBLE_LIMIT}
              onAction={onAction}
            />
          ))}
        </ul>
        {hiddenCount > 0 && (
          <div className="mt-3">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setExpanded((open) => !open)}
              aria-expanded={expanded}
              aria-controls={listId}
            >
              {expanded
                ? <ChevronUp size={ICON_SIZE.sm} aria-hidden="true" />
                : <ChevronDown size={ICON_SIZE.sm} aria-hidden="true" />}
              {expanded ? "Show fewer" : `Show ${hiddenCount} more`}
            </Button>
          </div>
        )}
      </Card>
    </section>
  );
}
