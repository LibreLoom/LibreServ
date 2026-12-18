import { useId } from "react";
import PropTypes from "prop-types";
import { ImagePlus, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const bareInput =
  "w-full bg-transparent text-primary outline-none no-focus-outline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const fieldClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-5 py-1.5 text-sm outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

/**
 * Turns a YouTube or Vimeo link into a privacy-friendly embed address.
 * Only https links on youtube.com, youtu.be and vimeo.com are accepted.
 * @param {unknown} url
 * @returns {string | null}
 */
// eslint-disable-next-line react-refresh/only-export-components -- helper is part of this component's public API
export function videoEmbedUrl(url) {
  if (typeof url !== "string") return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const idOk = (id) => (id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null);
  if (host === "youtu.be") {
    const id = idOk(u.pathname.split("/")[1]);
    return id ? `https://www.youtube-nocookie.com/embed/${id}` : null;
  }
  if (host === "youtube.com" || host === "m.youtube.com") {
    let id = null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] === "watch") id = idOk(u.searchParams.get("v"));
    else if (parts[0] === "embed" || parts[0] === "shorts") id = idOk(parts[1]);
    return id ? `https://www.youtube-nocookie.com/embed/${id}` : null;
  }
  if (host === "vimeo.com" || host === "player.vimeo.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    const id = parts.find((p) => /^\d+$/.test(p));
    return id ? `https://player.vimeo.com/video/${id}` : null;
  }
  return null;
}

const WIDTH_OPTIONS = [
  { value: "full", label: "Full width" },
  { value: "half", label: "Half width" },
];

/** Segmented control that picks whether a form item fills the row or half of it. */
export function WidthToggle({ width = "full", onChange, disabled = false }) {
  return (
    <SegmentedControl
      aria-label="Width"
      options={WIDTH_OPTIONS.map((o) => ({ ...o, disabled }))}
      value={width === "half" ? "half" : "full"}
      onChange={(v) => {
        if (!disabled) onChange?.(v);
      }}
    />
  );
}

WidthToggle.propTypes = {
  width: PropTypes.oneOf(["full", "half"]),
  onChange: PropTypes.func,
  disabled: PropTypes.bool,
};

/** Editing body for a non-question block: text, heading, divider, image or video. */
export default function LayoutBlockCard({
  block,
  canWrite = true,
  onPatch,
  onPickImage,
  onRemove,
  renderImage,
  Textarea: TextareaProp = "textarea",
}) {
  /** @type {any} */
  const Textarea = TextareaProp;
  const { type } = block;
  const url = block.config?.url || "";
  const embed = type === "video" ? videoEmbedUrl(url) : null;
  const badVideo = type === "video" && url.trim() !== "" && !embed;
  const imageAltId = useId();
  const videoUrlId = useId();

  return (
    <div className="space-y-3" data-layout-block={type}>
      {type === "text" || type === "rich_text" ? (
        <Textarea
          className={`${bareInput} resize-none text-sm`}
          rows={type === "rich_text" ? 6 : 3}
          value={block.label || ""}
          onChange={(e) => {
            const v = typeof e === "string" ? e : e.target.value;
            onPatch({ label: v });
          }}
          placeholder={type === "rich_text" ? "Write some text. Start a line with - for a bullet." : "Write some text"}
          aria-label={type === "rich_text" ? "Formatted text" : "Text"}
          disabled={!canWrite}
        />
      ) : null}

      {type === "heading" ? (
        <input
          className={`${bareInput} font-mono text-lg`}
          value={block.label || ""}
          onChange={(e) => onPatch({ label: e.target.value })}
          placeholder="Type a heading"
          aria-label="Heading"
          disabled={!canWrite}
        />
      ) : null}

      {type === "divider" ? (
        <div className="space-y-2">
          <hr className="border-t-2 border-secondary/30" aria-hidden="true" />
          <p className="text-sm text-primary">A line between parts of the form.</p>
        </div>
      ) : null}

      {type === "image" ? (
        <div className="space-y-3">
          {block.image ? (
            <div className="overflow-hidden rounded-large-element">{renderImage?.(block.image)}</div>
          ) : (
            <p className="text-sm text-primary">No picture yet.</p>
          )}
          {canWrite ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onPickImage?.()}>
                <ImagePlus size={ICON_SIZE.sm} aria-hidden="true" />
                Choose picture
              </Button>
              {block.image ? (
                <Button type="button" variant="outline" size="sm" onClick={() => onPatch({ image: "" })}>
                  <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
                  Remove picture
                </Button>
              ) : null}
            </div>
          ) : null}
          <div>
            <FieldLabel htmlFor={imageAltId} surface="secondary">
              Describe the picture
            </FieldLabel>
            <input
              id={imageAltId}
              className={fieldClass}
              value={block.imageAlt || ""}
              onChange={(e) => onPatch({ imageAlt: e.target.value })}
              disabled={!canWrite}
            />
          </div>
        </div>
      ) : null}

      {type === "video" ? (
        <div className="space-y-1">
          <div>
            <FieldLabel htmlFor={videoUrlId} surface="secondary">
              Video link
            </FieldLabel>
            <input
              id={videoUrlId}
              className={fieldClass}
              type="url"
              value={url}
              onChange={(e) => onPatch({ config: { url: e.target.value } })}
              aria-invalid={badVideo || undefined}
              disabled={!canWrite}
            />
          </div>
          <p className="text-sm text-primary">Paste a YouTube or Vimeo link.</p>
          {badVideo ? (
            <p role="alert" className="text-sm text-primary">
              That link is not a YouTube or Vimeo link that starts with https.
            </p>
          ) : null}
        </div>
      ) : null}

      {canWrite && onRemove ? (
        <div className="flex justify-end">
          <Button type="button" variant="ghost" size="sm" onClick={() => onRemove()}>
            <Trash2 size={ICON_SIZE.sm} aria-hidden="true" />
            Remove
          </Button>
        </div>
      ) : null}
    </div>
  );
}

LayoutBlockCard.propTypes = {
  block: PropTypes.shape({
    id: PropTypes.string,
    type: PropTypes.oneOf(["text", "rich_text", "heading", "divider", "image", "video"]).isRequired,
    label: PropTypes.string,
    image: PropTypes.string,
    imageAlt: PropTypes.string,
    config: PropTypes.shape({ url: PropTypes.string }),
  }).isRequired,
  canWrite: PropTypes.bool,
  onPatch: PropTypes.func.isRequired,
  onPickImage: PropTypes.func,
  onRemove: PropTypes.func,
  renderImage: PropTypes.func,
  Textarea: PropTypes.elementType,
};
