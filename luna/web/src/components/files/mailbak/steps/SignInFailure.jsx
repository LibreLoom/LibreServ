// The plain sentence a failed connection test produced, drawn as its own
// inset so the row of steps above it stays readable.
import PropTypes from "prop-types";
import { X } from "lucide-react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * @param {{ error?: string | null }} props
 */
export default function SignInFailure({ error }) {
  if (!error) return null;
  return (
    <Card surface="primary" padding={false}>
      <div className="flex items-start gap-3 px-4 py-3">
        <X size={ICON_SIZE.md} className="mt-0.5 shrink-0 text-error" aria-hidden="true" />
        <p className="text-sm">{error}</p>
      </div>
    </Card>
  );
}

SignInFailure.propTypes = {
  error: PropTypes.string,
};
