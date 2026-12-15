import { Trash2, Undo2 } from "lucide-react";
import Callout from "@libreloom/ui/components/common/Callout.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

/**
 * The staged-delete banner above a list. The frame's Save is the commit, so
 * the only action here is Undo. `label` replaces the default sentence for a
 * bulk case that names the sender and the space it frees.
 *
 * @param {{
 *   count?: number,
 *   onUndo?: () => void,
 *   label?: import("react").ReactNode,
 * }} props
 */
export default function PendingBanner({ count = 0, onUndo, label }) {
  const n = Number(count) || 0;
  if (n <= 0) return null;

  const text = label
    || `${n.toLocaleString()} message${n === 1 ? "" : "s"} will be deleted when you save`;

  return (
    <Callout
      tone="warning"
      icon={Trash2}
      surface="primary"
      action={onUndo ? (
        <Button size="sm" variant="outline" surface="primary" onClick={onUndo}>
          <Undo2 size={ICON_SIZE.sm} aria-hidden="true" />
          Undo
        </Button>
      ) : undefined}
    >
      {text}
    </Callout>
  );
}
