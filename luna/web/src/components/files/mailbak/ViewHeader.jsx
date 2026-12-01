import Card from "@libreloom/ui/components/cards/Card.jsx";

/**
 * The summary card at the top of a view: a heading, one short line under it,
 * and actions on the right. Used for Storage and Left your folders, where the
 * card itself is the total.
 *
 * @param {{
 *   title: import("react").ReactNode,
 *   subtitle?: import("react").ReactNode,
 *   actions?: import("react").ReactNode,
 *   className?: string,
 * }} props
 */
export default function ViewHeader({ title, subtitle, actions, className = "" }) {
  return (
    <Card padding={false} className={className}>
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h3 className="font-mono text-lg">{title}</h3>
          {subtitle ? <div className="text-sm">{subtitle}</div> : null}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </Card>
  );
}
