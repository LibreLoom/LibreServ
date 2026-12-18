import PropTypes from "prop-types";
import { AlertCircle } from "lucide-react";
import { cn } from "../../lib/utils";
import { ICON_SIZE } from "../../lib/ui-tokens";
import PathText from "./PathText.jsx";

/**
 * A plain-language error beside the thing that failed: a red icon carries the
 * tone, the words stay the surface's own text color. This is the form-level
 * error shape — a tinted card draws attention away from the field and reads
 * as a page-wide problem when only one answer was refused.
 *
 * Use it inside a form, dialog, or inline editor. For a page-level problem
 * that needs its own heading or a retry action, use PageNotice.
 *
 * `surface` names the backdrop it sits on, like Button: the default is a
 * card (`secondary`), and a field-level error on the page passes `primary`
 * so its words stay the page's text color.
 *
 * @param {{
 *   children: import("react").ReactNode,
 *   id?: string,
 *   className?: string,
 *   surface?: "primary" | "secondary",
 * }} props
 */
export default function InlineError({
  children,
  id,
  className = "",
  surface = "secondary",
}) {
  return (
    <p
      id={id}
      role="alert"
      className={cn(
        "m-late flex items-start gap-2 text-sm",
        surface === "primary" ? "text-secondary" : "text-primary",
        className,
      )}
    >
      <AlertCircle size={ICON_SIZE.sm} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
      <span>{typeof children === "string" ? <PathText text={children} /> : children}</span>
    </p>
  );
}

InlineError.propTypes = {
  children: PropTypes.node.isRequired,
  id: PropTypes.string,
  className: PropTypes.string,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};
