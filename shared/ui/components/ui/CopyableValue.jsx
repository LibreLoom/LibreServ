import { useState } from "react";
import Button from "./Button";
import { CopyGlyph } from "./CopyButton.jsx";
import { Tooltip } from "./Tooltip.jsx";
import { canUseClipboard, copyWithFeedback } from "../../utils/clipboard";
import { cn } from "../../lib/utils";

/**
 * Link / token / URL display with one-click copy on secure pages.
 *
 * The copy action sits inside the field end as an icon button: the copy glyph
 * swaps to a check while the label is available on hover, focus, and to
 * screen readers. On plain HTTP (LAN IP), shows selectable text and clear
 * guidance instead of a Copy button that cannot work.
 *
 * @param {object} props
 * @param {string} props.value
 * @param {string} [props.copyLabel="Copy"]
 * @param {string} [props.copiedLabel="Copied"]
 * @param {string} [props.ariaLabel]
 * @param {"primary"|"secondary"} [props.surface="secondary"]
 * @param {string} [props.className]
 * @param {boolean} [props.multiline=false]
 */
export default function CopyableValue({
  value,
  copyLabel = "Copy",
  copiedLabel = "Copied",
  ariaLabel = "Value to copy",
  surface = "secondary",
  className,
  multiline = false,
}) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const secure = canUseClipboard();
  const text = value == null ? "" : String(value);

  const fieldClass =
    surface === "primary"
      ? "surface-secondary border-2 border-primary/20"
      : "surface-primary border-2 border-secondary/30";
  const hintClass = surface === "primary" ? "text-secondary" : "text-primary";
  // The button sits inside the field, so its ghost chrome contrasts with the
  // field's surface, which is the opposite of the backdrop the field sits on.
  const fieldSurface = surface === "primary" ? "secondary" : "primary";

  function selectAll(e) {
    e.target.select();
  }

  if (!secure) {
    return (
      <div className={cn("space-y-2", className)} data-slot="copyable-value">
        <p className={cn("m-late text-sm", hintClass)}>
          Select the text below, then copy it.
        </p>
        {multiline ? (
          <textarea
            readOnly
            rows={3}
            className={cn(
              "w-full rounded-large-element px-4 py-2 text-sm font-mono break-all resize-y",
              fieldClass,
            )}
            value={text}
            onFocus={selectAll}
            aria-label={ariaLabel}
          />
        ) : (
          <input
            readOnly
            className={cn("w-full rounded-pill px-4 py-2 text-sm font-mono", fieldClass)}
            value={text}
            onFocus={selectAll}
            aria-label={ariaLabel}
          />
        )}
      </div>
    );
  }

  return (
    <div className={cn("space-y-2", className)} data-slot="copyable-value">
      <div className="relative">
        {multiline ? (
          <textarea
            readOnly
            rows={3}
            className={cn(
              "w-full rounded-large-element py-2 pl-4 pr-12 text-sm font-mono break-all resize-y",
              fieldClass,
            )}
            value={text}
            onFocus={selectAll}
            aria-label={ariaLabel}
          />
        ) : (
          <input
            readOnly
            className={cn("w-full min-w-0 rounded-pill py-2 pl-4 pr-12 text-sm font-mono", fieldClass)}
            value={text}
            onFocus={selectAll}
            aria-label={ariaLabel}
          />
        )}
        <Tooltip
          content={copied ? copiedLabel : copyLabel}
          surface={fieldSurface}
          className={cn(
            "absolute right-1.5",
            multiline ? "top-1.5" : "top-1/2 -translate-y-1/2",
          )}
        >
          <Button
            type="button"
            size="iconSm"
            variant="ghost"
            surface={fieldSurface}
            aria-label={copied ? copiedLabel : copyLabel}
            haptic={null}
            onClick={() =>
              copyWithFeedback(text, setCopied, {
                onSuccess: () => setFailed(false),
                onError: () => setFailed(true),
              })
            }
          >
            <CopyGlyph copied={copied} />
          </Button>
        </Tooltip>
      </div>
      {failed && (
        <p className={cn("m-late text-sm", hintClass)}>
          Copy didn't work in this browser. Select the text and copy it.
        </p>
      )}
    </div>
  );
}
