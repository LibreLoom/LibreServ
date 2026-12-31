import { useEffect, useId, useRef, useState } from "react";
import PropTypes from "prop-types";
import { GitMerge, Search, X } from "lucide-react";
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
 * Merge another named person into the current person. Only named people are
 * offered as targets; unnamed groups are named first through the naming sheet.
 *
 * @param {{
 *   open: boolean,
 *   person?: PersonEntry|null,
 *   candidates?: PersonEntry[],
 *   busy?: boolean,
 *   error?: string,
 *   onClose?: () => void,
 *   onMerge?: (candidate: PersonEntry) => void,
 *   overlayClassName?: string,
 * }} props
 */
export default function MergePeopleModal({
  open,
  person = null,
  candidates = EMPTY_LIST,
  busy = false,
  error = "",
  onClose,
  onMerge,
  overlayClassName = "",
}) {
  const [query, setQuery] = useState("");
  const searchId = useId();
  const searchRef = useRef(/** @type {HTMLInputElement|null} */ (null));
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- start each merge dialog with an empty search
    setQuery("");
  }, [open, person?.id]);

  const others = candidates.filter(
    (candidate) => !person?.id || candidate?.id !== person.id,
  );
  const filtered = needle
    ? others.filter((candidate) =>
        Boolean(candidate?.name && String(candidate.name).toLowerCase().includes(needle)),
      )
    : others;

  return (
    <ModalCard
      open={open}
      title="Merge with another person"
      onClose={onClose}
      initialFocusRef={searchRef}
      overlayClassName={overlayClassName}
    >
      {({ close }) => (
        <div className="space-y-4">
          <p className="text-sm">Both sets of photos will appear under one name.</p>
          <ModalErrorNotice error={error} />

          <div>
            <FieldLabel htmlFor={searchId} surface="secondary">
              Find a person
            </FieldLabel>
            <div className="relative rounded-pill surface-primary border-2 border-secondary/30 focus-within:border-accent">
              <Search
                size={16}
                className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                id={searchId}
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault();
                    setQuery("");
                  }
                }}
                placeholder="Search people…"
                aria-label="Search people"
                disabled={busy}
                className="w-full rounded-pill bg-transparent py-2 pl-11 pr-4 text-sm outline-none focus:outline-none no-focus-outline disabled:opacity-50 [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-cancel-button]:hidden"
              />
            </div>
          </div>

          <div
            role="group"
            aria-label="People"
            className="max-h-64 space-y-1 overflow-y-auto overscroll-contain rounded-large-element surface-primary border-2 border-secondary/20 p-2"
          >
            {filtered.length === 0 ? (
              <p className="px-3 py-4 text-sm text-secondary">
                {needle
                  ? `No people match “${query.trim()}”.`
                  : "No other people to merge with."}
              </p>
            ) : (
              filtered.map((candidate) => (
                <div
                  key={candidate.id}
                  className="flex items-center gap-2.5 rounded-pill px-3 py-1.5"
                >
                  <FaceCrop cover={candidate.cover} size={36} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm">
                      {candidate.name || "Unnamed group"}
                    </p>
                    <p className="text-xs">{photoCount(candidate.count)}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    surface="primary"
                    disabled={busy}
                    aria-label={`Merge with ${candidate.name || "unnamed group"}`}
                    onClick={() => onMerge?.(candidate)}
                  >
                    <GitMerge size={ICON_SIZE.sm} aria-hidden="true" />
                    Merge
                  </Button>
                </div>
              ))
            )}
          </div>

          <div className="flex justify-end gap-3 pt-1">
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
          </div>
        </div>
      )}
    </ModalCard>
  );
}

MergePeopleModal.propTypes = {
  open: PropTypes.bool.isRequired,
  person: PropTypes.object,
  candidates: PropTypes.arrayOf(PropTypes.object),
  busy: PropTypes.bool,
  error: PropTypes.string,
  onClose: PropTypes.func,
  onMerge: PropTypes.func,
  overlayClassName: PropTypes.string,
};
