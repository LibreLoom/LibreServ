import PropTypes from "prop-types";
import { Plus, Trash2 } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import { InfoHint } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const MIN = { rows: 1, columns: 2 };
const NOUN = { rows: "row", columns: "column" };

const pillClass =
  "flex min-w-0 flex-1 items-center rounded-pill border-2 border-secondary/30 surface-primary px-4 text-base";

function MatrixList({ list, items, canWrite, onAdd, onRename, onRemove }) {
  const noun = NOUN[list];
  const title = list === "rows" ? "Rows" : "Columns";
  const label = noun.charAt(0).toUpperCase() + noun.slice(1);
  const atMinimum = items.length <= MIN[list];
  const counts = new Map();
  for (const item of items) {
    const key = item.label.trim();
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }

  return (
    <div className="rounded-large-element surface-secondary p-5 space-y-3">
      <h4 className="font-mono text-base text-primary">{title}</h4>
      <div className="flex flex-col">
        {items.map((item, index) => {
          const duplicate = (counts.get(item.label.trim()) || 0) > 1;
          return (
            <div key={item.id} className="pb-2">
              <div className="flex items-center gap-2">
                <div className={pillClass}>
                  <input
                    className="min-w-0 flex-1 bg-transparent py-3 text-base text-secondary outline-none no-focus-outline"
                    value={item.label}
                    onChange={(e) => onRename(list, item.id, e.target.value)}
                    placeholder={`Type a ${noun} name`}
                    aria-label={`${label} ${index + 1}`}
                    aria-invalid={duplicate || undefined}
                    disabled={!canWrite}
                  />
                </div>
                {canWrite && (
                  <>
                    <Button
                      variant="ghost"
                      surface="secondary"
                      size="iconSm"
                      aria-label={`Remove ${noun} ${index + 1}`}
                      tooltip={atMinimum ? undefined : `Remove this ${noun}`}
                      disabled={atMinimum}
                      onClick={() => onRemove(list, item.id)}
                    >
                      <Trash2 size={ICON_SIZE.xs} aria-hidden="true" />
                    </Button>
                    {atMinimum && (
                      <InfoHint
                        surface="secondary"
                        content={`A grid needs at least ${MIN[list]} ${MIN[list] === 1 ? noun : `${noun}s`}.`}
                      />
                    )}
                  </>
                )}
              </div>
              {duplicate && <p className="mt-1 text-xs">Each {noun} needs a different name.</p>}
            </div>
          );
        })}
      </div>
      {canWrite && (
        <Button variant="outline" surface="secondary" size="sm" onClick={() => onAdd(list)}>
          <Plus size={ICON_SIZE.xs} aria-hidden="true" />
          Add {noun}
        </Button>
      )}
    </div>
  );
}

const itemsShape = PropTypes.arrayOf(
  PropTypes.shape({ id: PropTypes.string, label: PropTypes.string }),
);

MatrixList.propTypes = {
  list: PropTypes.oneOf(["rows", "columns"]).isRequired,
  items: itemsShape.isRequired,
  canWrite: PropTypes.bool,
  onAdd: PropTypes.func.isRequired,
  onRename: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
};

/**
 * Row and column editors for a grid question.
 * @param {{ rows: {id:string,label:string}[], columns: {id:string,label:string}[], canWrite?: boolean,
 *   onAdd: (list: 'rows'|'columns') => void, onRename: (list: 'rows'|'columns', id: string, label: string) => void,
 *   onRemove: (list: 'rows'|'columns', id: string) => void }} props
 */
export default function MatrixOptions({ rows, columns, canWrite = false, onAdd, onRename, onRemove }) {
  const handlers = { canWrite, onAdd, onRename, onRemove };
  return (
    <div className="space-y-3">
      <MatrixList list="rows" items={rows} {...handlers} />
      <MatrixList list="columns" items={columns} {...handlers} />
    </div>
  );
}

MatrixOptions.propTypes = {
  rows: itemsShape.isRequired,
  columns: itemsShape.isRequired,
  canWrite: PropTypes.bool,
  onAdd: PropTypes.func.isRequired,
  onRename: PropTypes.func.isRequired,
  onRemove: PropTypes.func.isRequired,
};
