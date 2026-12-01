// Search and Photos step: three switches that decide whether the backed-up
// mail joins Luna's search, text reading and photo library.
import { useEffect, useRef } from "react";
import PropTypes from "prop-types";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";

const SWITCHES = [
  ["index_search", "Search this backup from anywhere"],
  ["index_ocr", "Read text in attachments"],
  ["index_photos", "Show attachment photos in Photos"],
];

/**
 * @param {{
 *   value: { index_search?: boolean, index_ocr?: boolean, index_photos?: boolean },
 *   onChange: (patch: any) => void,
 *   ctx: {
 *     file: { driveId: string, path: string },
 *     canWrite: boolean,
 *     mode: "wizard" | "settings",
 *     onValid?: (ok: boolean) => void,
 *   },
 * }} props
 */
export default function SearchStep({ value, onChange, ctx }) {
  const { onValid } = ctx;
  const reportedValid = useRef(false);

  useEffect(() => {
    if (reportedValid.current) return;
    reportedValid.current = true;
    onValid?.(true);
  }, [onValid]);

  return (
    <div className="space-y-3">
      <Card surface="primary" padding={false}>
        {SWITCHES.map(([key, label], index) => (
          <div
            key={key}
            className={cn(
              "px-4 py-3",
              index < SWITCHES.length - 1 && "border-b border-secondary/10",
            )}
          >
            <Toggle
              surface="primary"
              checked={value[key] !== false}
              onChange={(on) => onChange({ [key]: on })}
              disabled={!ctx.canWrite}
              label={label}
            />
          </div>
        ))}
      </Card>
      <p className="text-sm">Turn these off to keep this mail out of search and Photos.</p>
    </div>
  );
}

SearchStep.propTypes = {
  value: PropTypes.shape({
    index_search: PropTypes.bool,
    index_ocr: PropTypes.bool,
    index_photos: PropTypes.bool,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  ctx: PropTypes.shape({
    file: PropTypes.shape({ driveId: PropTypes.string, path: PropTypes.string }).isRequired,
    canWrite: PropTypes.bool,
    mode: PropTypes.oneOf(["wizard", "settings"]),
    onValid: PropTypes.func,
  }).isRequired,
};
