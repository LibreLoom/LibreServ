import { useEffect, useId, useRef, useState } from "react";
import PropTypes from "prop-types";
import { GitMerge, Save, X } from "lucide-react";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import FieldLabel from "@libreloom/ui/components/common/forms/FieldLabel.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FaceCrop from "./FaceCrop.jsx";

const EMPTY_LIST = [];

/**
 * @typedef {import("./PeopleRow.jsx").PersonEntry} PersonEntry
 */

/*** @param {number|undefined} count */
function photoCount(count) {
  const value = Number.isFinite(count) ? Number(count) : 0;
  return `${value} ${value === 1 ? "photo" : "photos"}`;
}

/**
 * Name an unnamed group or rename an existing person. Suggestions offer a
 * one-tap merge into another group; naming and merging stay local.
 *
 * @param {{
 *   open: boolean,
 *   mode?: "name"|"rename",
 *   target?: PersonEntry|null,
 *   suggestions?: PersonEntry[],
 *   busy?: boolean,
 *   error?: string,
 *   onClose?: () => void,
 *   onSave?: (name: string) => void,
 *   onMerge?: (suggestion: PersonEntry) => void,
 *   overlayClassName?: string,
 * }} props
 */
export default function NamePersonModal({
  open,
  mode = "name",
  target = null,
  suggestions = EMPTY_LIST,
  busy = false,
  error = "",
  onClose,
  onSave,
  onMerge,
  overlayClassName = "",
}) {
  const [name, setName] = useState("");
  const inputId = useId();
  const nameRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  const trimmed = name.trim();
  const shownSuggestions = suggestions.slice(0, 3);

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset the name field when the sheet opens or changes target
    setName(target?.name || "");
  }, [open, mode, target?.id, target?.name]);

  function submit() {
    if (!trimmed || busy) return;
    onSave?.(trimmed);
  }

  return (
    <ModalCard
      open={open}
      title={mode === "rename" ? "Rename person" : "Name this person"}
      onClose={onClose}
      initialFocusRef={nameRef}
      overlayClassName={overlayClassName}
    >
      {({ close }) => (
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <ModalErrorNotice error={error} />

          <div className="flex items-center gap-3">
            <FaceCrop cover={target?.cover} size={64} />
            <div className="min-w-0">
              <p className="truncate font-mono text-sm">
                {target?.name || "Unnamed group"}
              </p>
              <p className="mt-0.5 text-xs">
                · {photoCount(target?.count)}
              </p>
            </div>
          </div>

          <div>
            <FieldLabel htmlFor={inputId} surface="secondary">
              Name
            </FieldLabel>
            <input
              id={inputId}
              ref={nameRef}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
              autoComplete="off"
              disabled={busy}
              className="w-full rounded-pill surface-primary border-2 border-secondary/30 px-5 py-2 text-sm font-mono focus:border-accent focus:outline-none no-focus-outline disabled:opacity-50"
            />
          </div>

          {shownSuggestions.length > 0 ? (
            <section className="space-y-2" aria-labelledby={`${inputId}-suggestions`}>
              <h3 id={`${inputId}-suggestions`} className="font-mono text-sm">
                Looks like the same person
              </h3>
              <ul className="space-y-2">
                {shownSuggestions.map((suggestion, index) => (
                  <li
                    key={suggestion.id || index}
                    className="flex items-center gap-3 rounded-large-element surface-primary p-2.5"
                  >
                    <FaceCrop cover={suggestion.cover} size={36} />
                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span className="truncate font-mono text-sm">
                        {suggestion.name || "Unnamed group"}
                      </span>
                      <span className="shrink-0 text-xs text-secondary">
                        {photoCount(suggestion.count)}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      surface="primary"
                      disabled={busy}
                      aria-label={`Merge with ${suggestion.name || "unnamed group"}`}
                      onClick={() => onMerge?.(suggestion)}
                    >
                      <GitMerge size={ICON_SIZE.sm} aria-hidden="true" />
                      Merge
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <p className="text-xs">Names stay on this Luna.</p>

          <div className="flex flex-wrap justify-end gap-3 pt-1">
            <Button
              type="button"
              variant="outline"
              surface="secondary"
              onClick={close}
              disabled={busy}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              surface="secondary"
              loading={busy}
              disabled={!trimmed || busy}
            >
              <Save size={ICON_SIZE.sm} aria-hidden="true" />
              Save
            </Button>
          </div>
        </form>
      )}
    </ModalCard>
  );
}

NamePersonModal.propTypes = {
  open: PropTypes.bool.isRequired,
  mode: PropTypes.oneOf(["name", "rename"]),
  target: PropTypes.object,
  suggestions: PropTypes.arrayOf(PropTypes.object),
  busy: PropTypes.bool,
  error: PropTypes.string,
  onClose: PropTypes.func,
  onSave: PropTypes.func,
  onMerge: PropTypes.func,
  overlayClassName: PropTypes.string,
};
