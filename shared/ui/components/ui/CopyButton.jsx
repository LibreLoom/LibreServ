import PropTypes from "prop-types";
import { Check, Copy } from "lucide-react";
import Button from "./Button";
import { cn } from "../../lib/utils";
import { ICON_SIZE } from "../../lib/ui-tokens";

/**
 * The copy icon swapping to a check. Both glyphs share one 16 px slot and
 * cross-fade with the shared motion recipes, so nothing around them moves.
 *
 * @param {{ copied: boolean, className?: string }} props
 */
export function CopyGlyph({ copied, className = "" }) {
  return (
    <span
      className={cn(
        "relative inline-flex size-4 shrink-0 items-center justify-center",
        className,
      )}
      aria-hidden="true"
    >
      <Copy
        size={ICON_SIZE.md}
        className={cn(
          "m-tick absolute",
          copied ? "scale-50 opacity-0" : "scale-100 opacity-100",
        )}
      />
      <Check
        size={ICON_SIZE.md}
        className="m-check absolute"
        data-checked={copied ? "true" : "false"}
      />
    </span>
  );
}

CopyGlyph.propTypes = {
  copied: PropTypes.bool.isRequired,
  className: PropTypes.string,
};

/**
 * Standalone copy button: the copy glyph becomes a check and the label
 * becomes "Copied" in a fixed-width slot. The outcome haptic comes from the
 * clipboard helper, so the button itself does not add a second tap.
 *
 * @param {{
 *   copied: boolean,
 *   label?: string,
 *   copiedLabel?: string,
 *   className?: string,
 *   haptic?: string | null,
 *   [key: string]: any,
 * }} props
 */
export default function CopyButton({
  copied,
  label = "Copy",
  copiedLabel = "Copied",
  className = "",
  haptic = null,
  ...props
}) {
  return (
    <Button
      variant="outline"
      haptic={haptic}
      className={className}
      {...props}
    >
      <CopyGlyph copied={copied} />
      <span className="inline-grid justify-items-center">
        <span
          aria-hidden={copied || undefined}
          className={cn(
            "col-start-1 row-start-1 m-fade",
            copied && "opacity-0",
          )}
        >
          {label}
        </span>
        <span
          aria-hidden={!copied || undefined}
          className={cn(
            "col-start-1 row-start-1 m-fade",
            !copied && "opacity-0",
          )}
        >
          {copiedLabel}
        </span>
      </span>
    </Button>
  );
}

CopyButton.propTypes = {
  copied: PropTypes.bool.isRequired,
  label: PropTypes.string,
  copiedLabel: PropTypes.string,
  className: PropTypes.string,
  haptic: PropTypes.string,
};
