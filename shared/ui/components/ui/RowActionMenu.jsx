import { useState } from "react";
import PropTypes from "prop-types";
import { Ellipsis } from "lucide-react";
import Button from "./Button.jsx";
import CardButton from "./CardButton.jsx";
import ModalCard from "../cards/ModalCard.jsx";

/**
 * One action a row can offer. The row renders it as an icon button on wide
 * screens and as a tile in the phone sheet — same list, same order.
 *
 * @typedef {object} RowAction
 * @property {string} key
 * @property {string} label Visible words in the sheet, and the icon's tooltip.
 * @property {string} [aria] The icon button's accessible name, when it isn't `label`.
 * @property {import('react').ElementType} [icon]
 * @property {boolean} [danger] Paints the sheet tile as destructive.
 * @property {boolean} [text] The wide row spells this one out instead of an icon.
 * @property {boolean} [rowHidden] Sheet only: the row draws this action itself.
 * @property {string} [to] A router path: the sheet row becomes a link.
 * @property {string} [href] A plain link (a download) instead of a button.
 * @property {() => void} [run] Everything else is a button.
 */

/**
 * The body of a row's action sheet: the actions as one grid of tiles, icon
 * over label. Icon only, icon over label, and equal heights mean the eye finds
 * an action by its picture instead of reading five full-width bars; the grid
 * reflows to two columns on a narrow phone. Rendered inside a `ModalCard`,
 * which supplies `close`.
 *
 * @param {{ actions: RowAction[], close: () => void }} props
 */
export function RowActionSheet({ actions, close }) {
  // Four actions read as a square, not a row of three and a stray one.
  // Otherwise 7rem minimum tracks: three tiles across a `sm` modal, two on a
  // phone, and no empty track when a row offers one or two actions.
  const columns =
    actions.length === 4
      ? "grid-cols-2"
      : "grid-cols-[repeat(auto-fit,minmax(7rem,1fr))]";
  return (
    <div className={`grid ${columns} auto-rows-fr gap-2`}>
      {actions.map(({ key, label, icon: Icon, danger, to, href, run }) => (
        <CardButton
          key={key}
          layout="tile"
          variant={danger ? "danger" : "default"}
          action={to}
          actionLabel={label}
          icon={Icon}
          className="mt-0"
          onClick={() => {
            close();
            if (href) window.location.assign(href);
            else run?.();
          }}
        >
          {label}
        </CardButton>
      ))}
    </div>
  );
}

RowActionSheet.propTypes = {
  actions: PropTypes.arrayOf(PropTypes.shape({
    key: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
    icon: PropTypes.elementType,
    danger: PropTypes.bool,
    to: PropTypes.string,
    href: PropTypes.string,
    run: PropTypes.func,
  })).isRequired,
  close: PropTypes.func.isRequired,
};

/**
 * The actions button: one three-dot button that opens a sheet of the row's
 * actions, instead of a wall of icons squeezing the name away. Phone rows use
 * it for everything; drive cards use it on every screen for their rare actions.
 *
 * Universal Search and the file explorer each used to own a copy of this, and
 * they drifted — one sheet's destructive row kept the danger card's extra
 * padding and came out half again as tall as the actions around it. One
 * component means one size for every row in the sheet.
 *
 * `surface` is the only thing the two contexts disagree on: search results are
 * `surface-primary` rows, file rows sit on whatever surface the listing uses.
 *
 * A caller with its own sheet body (the explorer, whose rows carry more
 * actions than the built-in set) passes `renderSheet` instead of `actions`;
 * it should return `<RowActionSheet>` so the tiles keep one shape.
 *
 * @param {{
 *   label: string,
 *   actions?: RowAction[],
 *   renderSheet?: (close: () => void) => import('react').ReactNode,
 *   surface?: "primary" | "secondary",
 *   size?: "md" | "sm",
 *   tabIndex?: number,
 * }} props
 *
 * `size="sm"` matches the small buttons beside it on a card's button row.
 */
export default function RowActionMenu({ label, actions, renderSheet, surface = "secondary", size = "md", tabIndex }) {
  const [status, setStatus] = useState("unused");
  return (
    <>
      <Button
        variant="outline"
        surface={surface}
        size={size === "sm" ? "iconSm" : "icon"}
        className={size === "sm" ? undefined : "size-11"}
        aria-label={`Actions for ${label}`}
        aria-haspopup="dialog"
        tabIndex={tabIndex}
        onClick={() => setStatus("open")}
      >
        <Ellipsis size={size === "sm" ? 16 : 24} aria-hidden="true" />
      </Button>
      {status !== "unused" && (
        <ModalCard open={status === "open"} title={label} size="sm" onClose={() => setStatus("closed")}>
          {({ close }) => (renderSheet ? renderSheet(close) : <RowActionSheet actions={actions} close={close} />)}
        </ModalCard>
      )}
    </>
  );
}

RowActionMenu.propTypes = {
  label: PropTypes.string.isRequired,
  actions: PropTypes.arrayOf(PropTypes.shape({
    key: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
    icon: PropTypes.elementType,
    danger: PropTypes.bool,
    to: PropTypes.string,
    href: PropTypes.string,
    run: PropTypes.func,
  })),
  renderSheet: PropTypes.func,
  surface: PropTypes.oneOf(["primary", "secondary"]),
  size: PropTypes.oneOf(["md", "sm"]),
  tabIndex: PropTypes.number,
};
