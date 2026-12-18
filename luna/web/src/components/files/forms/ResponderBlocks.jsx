import PropTypes from "prop-types";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { videoEmbedUrl } from "./LayoutBlockCard.jsx";
import { formattedBlocks } from "./formattedText.js";
import { ArrowLeft, ArrowRight, Send } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** Paragraphs and bullet lists for a formatted text block. */
function FormattedText({ text }) {
  return (
    <div className="space-y-2 text-sm" data-layout-block="rich_text">
      {formattedBlocks(text).map((block, i) =>
        block.kind === "ul" ? (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {block.items.map((item, j) => (
              <li key={j}>{item}</li>
            ))}
          </ul>
        ) : (
          <p key={i} className="whitespace-pre-wrap">
            {block.text}
          </p>
        ),
      )}
    </div>
  );
}

FormattedText.propTypes = { text: PropTypes.string };

/** Read-only rendering of a non-question block for the responder page. */
export function LayoutBlock({ block, renderImage = undefined }) {
  const { type } = block;
  if (type === "text") {
    return (
      <p className="whitespace-pre-wrap text-sm" data-layout-block="text">
        {block.label || ""}
      </p>
    );
  }
  if (type === "rich_text") {
    return <FormattedText text={block.label || ""} />;
  }
  if (type === "heading") {
    return (
      <h2 className="font-mono text-lg" data-layout-block="heading">
        {block.label || ""}
      </h2>
    );
  }
  if (type === "divider") {
    return <hr className="border-t-2 border-accent" data-layout-block="divider" />;
  }
  if (type === "image") {
    if (!block.image) return null;
    return (
      <figure className="space-y-1" data-layout-block="image">
        <div className="overflow-hidden rounded-large-element">{renderImage?.(block.image)}</div>
        {block.imageAlt ? <figcaption className="sr-only">{block.imageAlt}</figcaption> : null}
      </figure>
    );
  }
  if (type === "video") {
    const embed = videoEmbedUrl(block.config?.url);
    if (!embed) return null;
    return (
      <div className="aspect-video overflow-hidden rounded-large-element" data-layout-block="video">
        <iframe
          src={embed}
          title={block.label || "Video"}
          className="h-full w-full"
          sandbox="allow-scripts allow-same-origin allow-presentation"
          allowFullScreen
          loading="lazy"
        />
      </div>
    );
  }
  return null;
}

LayoutBlock.propTypes = {
  block: PropTypes.shape({
    type: PropTypes.string.isRequired,
    label: PropTypes.string,
    image: PropTypes.string,
    imageAlt: PropTypes.string,
    config: PropTypes.shape({ url: PropTypes.string }),
  }).isRequired,
  renderImage: PropTypes.func,
};

/** Title and optional description that open a section. */
export function SectionHeader({ title = "", description = "" }) {
  if (!title && !description) return null;
  return (
    <header className="space-y-1">
      {title ? <h2 className="font-mono text-xl">{title}</h2> : null}
      {description ? <p className="text-sm">{description}</p> : null}
    </header>
  );
}

SectionHeader.propTypes = {
  title: PropTypes.string,
  description: PropTypes.string,
};

/** Thin progress bar with a "Page 2 of 4" label; hidden for single-page forms. */
export function PageProgress({ current, total }) {
  if (!(total > 1)) return null;
  const pct = Math.min(100, Math.max(0, (current / total) * 100));
  return (
    <div className="space-y-1">
      <p className="text-sm">{`Page ${current} of ${total}`}</p>
      <div
        role="progressbar"
        aria-label="Form progress"
        aria-valuemin={1}
        aria-valuemax={total}
        aria-valuenow={current}
        className="h-1.5 w-full overflow-hidden rounded-pill border border-accent"
      >
        <div
          className="h-full rounded-pill surface-secondary m-state"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

PageProgress.propTypes = {
  current: PropTypes.number.isRequired,
  total: PropTypes.number.isRequired,
};

/** Back and Next or Submit buttons under a page of questions. */
export function PageNav({
  canBack = false,
  isLast = false,
  submitText = "",
  submitting = false,
  onBack = undefined,
  onNext = undefined,
  onSubmit = undefined,
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      {canBack ? (
        <Button type="button" variant="ghost" surface="primary" size="lg" onClick={() => onBack?.()}>
          <ArrowLeft size={ICON_SIZE.sm} aria-hidden="true" />
          Back
        </Button>
      ) : (
        <span />
      )}
      {isLast ? (
        <Button
          type="button"
          variant="secondary"
          surface="primary"
          size="lg"
          disabled={submitting}
          onClick={() => onSubmit?.()}
        >
          {submitText || "Submit"}
          <Send size={ICON_SIZE.sm} aria-hidden="true" />
        </Button>
      ) : (
        <Button type="button" variant="secondary" surface="primary" size="lg" onClick={() => onNext?.()}>
          Next
          <ArrowRight size={ICON_SIZE.sm} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

PageNav.propTypes = {
  canBack: PropTypes.bool,
  isLast: PropTypes.bool,
  submitText: PropTypes.string,
  submitting: PropTypes.bool,
  onBack: PropTypes.func,
  onNext: PropTypes.func,
  onSubmit: PropTypes.func,
};
