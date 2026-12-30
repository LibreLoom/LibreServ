import { Children, isValidElement, useId, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import { haptic } from "@libreloom/ui/utils/haptics.js";

/** Number of bullet items shown in release notes before folding the rest. */
const VISIBLE_CHANGES_LIMIT = 25;

/**
 * Release notes list that folds long changelogs behind an inline link-style button.
 * @param {import("react").HTMLAttributes<HTMLUListElement> & { node?: unknown }} props
 */
function CollapsibleChangesList({ children, node: _node, ...props }) {
  const [expanded, setExpanded] = useState(false);
  const overflowId = useId();
  const items = Children.toArray(children).filter(isValidElement);

  if (items.length <= VISIBLE_CHANGES_LIMIT) {
    return (
      <ul className="list-disc list-inside mb-3 ml-4 last:mb-0" {...props}>
        {children}
      </ul>
    );
  }

  const visible = items.slice(0, VISIBLE_CHANGES_LIMIT);
  const overflow = items.slice(VISIBLE_CHANGES_LIMIT);
  const remaining = overflow.length;
  const moreLabel = remaining === 1 ? "…and 1 more change" : `…and ${remaining} more changes`;

  return (
    <div className="mb-3 last:mb-0">
      <ul className="list-disc list-inside ml-4" {...props}>
        {visible}
      </ul>
      <div
        id={overflowId}
        className="m-expand"
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded || undefined}
        inert={!expanded || undefined}
      >
        <div className="min-h-0">
          <ul className="list-disc list-inside ml-4" {...props}>
            {overflow}
          </ul>
        </div>
      </div>
      <ul className="list-disc list-inside ml-4">
        <li className={expanded ? "list-none mb-1 text-secondary" : "mb-1 text-secondary"}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={overflowId}
            onClick={() => {
              haptic("light");
              setExpanded((open) => !open);
            }}
            className="inline-block text-secondary underline decoration-accent underline-offset-2 hover:decoration-current cursor-pointer m-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
          >
            {expanded ? "Show fewer" : moreLabel}
          </button>
        </li>
      </ul>
    </div>
  );
}

const RELEASE_NOTES_COMPONENTS = {
  h1: (props) => (
    <h1
      className="text-3xl font-mono font-normal mb-3 mt-0 first:mt-0 text-secondary"
      {...props}
    />
  ),
  h2: (props) => (
    <h2
      className="text-2xl font-mono font-normal mb-3 mt-3 first:mt-0 text-secondary"
      {...props}
    />
  ),
  h3: (props) => (
    <h3
      className="text-xl font-mono font-normal mb-2 mt-2 first:mt-0 text-secondary"
      {...props}
    />
  ),
  p: (props) => <p className="mb-3 last:mb-0 text-secondary" {...props} />,
  ul: CollapsibleChangesList,
  ol: (props) => (
    <ol className="list-decimal list-inside mb-3 ml-4 last:mb-0" {...props} />
  ),
  li: (props) => <li className="mb-1 text-secondary" {...props} />,
  a: (props) => <a className="link-accent-card" {...props} />,
};

/**
 * Markdown body of the "What's new" modal. Split into its own chunk so the
 * Markdown parser and sanitizer are not part of the About settings chunk.
 * @param {{ notes: string }} props
 */
export default function ReleaseNotesBody({ notes }) {
  return (
    <ReactMarkdown
      rehypePlugins={[rehypeSanitize]}
      components={RELEASE_NOTES_COMPONENTS}
    >
      {notes}
    </ReactMarkdown>
  );
}
