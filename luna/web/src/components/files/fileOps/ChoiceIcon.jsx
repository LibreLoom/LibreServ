import PropTypes from "prop-types";
import { Check, Copy, RefreshCw, SkipForward } from "lucide-react";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/** The icon for a conflict choice, shared by every place that offers one. */
const ICONS = {
  confirm: Check,
  replace: RefreshCw,
  keep_both: Copy,
  skip: SkipForward,
};

/**
 * @param {{ choice: string }} props
 */
export default function ChoiceIcon({ choice }) {
  const Icon = ICONS[choice];
  if (!Icon) return null;
  return <Icon size={ICON_SIZE.sm} aria-hidden="true" />;
}

ChoiceIcon.propTypes = {
  choice: PropTypes.string.isRequired,
};
