import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import { Check, UserX, X } from "lucide-react";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import ModalErrorNotice from "@libreloom/ui/components/common/ModalErrorNotice.jsx";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import FaceCrop from "./FaceCrop.jsx";

const EMPTY_LIST = [];

/**
 * @typedef {{
 *   id?: string,
 *   face_uid?: string,
 *   cover?: import("./FaceCrop.jsx").FaceCover,
 * }} FaceItem
 */

/**
 * @param {FaceItem} face
 * @param {number} index
 */
function faceKey(face, index) {
  return face?.id ?? face?.face_uid ?? `face-${index}`;
}

/**
 * Face picker for weakening a person: select faces that belong to someone
 * else and remove them from this person. Removal returns them to grouping.
 *
 * @param {{
 *   open: boolean,
 *   person?: { id?: string, name?: string|null }|null,
 *   faces?: FaceItem[],
 *   busy?: boolean,
 *   error?: string,
 *   onClose?: () => void,
 *   onRemove?: (faceIds: string[]) => void,
 *   overlayClassName?: string,
 * }} props
 */
export default function PersonFacesModal({
  open,
  person = null,
  faces = EMPTY_LIST,
  busy = false,
  error = "",
  onClose,
  onRemove,
  overlayClassName = "",
}) {
  const [selected, setSelected] = useState(() => new Set());

  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- start each face picker with nothing selected
    setSelected(new Set());
  }, [open, person?.id]);

  const selectedIds = faces
    .filter((face, index) => selected.has(faceKey(face, index)))
    .map((face) => face?.id ?? face?.face_uid)
    .filter((id) => id != null);

  function toggle(face, index) {
    if (busy) return;
    haptic("selection");
    const key = faceKey(face, index);
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const title = person?.name ? `Faces of ${person.name}` : "Faces of this person";

  return (
    <ModalCard
      open={open}
      title={title}
      onClose={onClose}
      overlayClassName={overlayClassName}
    >
      {({ close }) => (
        <div className="space-y-4">
          <p className="text-sm">Pick faces that belong to someone else.</p>
          <ModalErrorNotice error={error} />

          {faces.length === 0 ? (
            <p className="text-sm">No faces to pick.</p>
          ) : (
            <div
              role="group"
              aria-label="Faces"
              className="max-h-72 overflow-y-auto overscroll-contain rounded-large-element surface-primary border-2 border-secondary/20 p-3"
            >
              <div className="grid grid-cols-4 gap-3 sm:grid-cols-5">
                {faces.map((face, index) => {
                  const key = faceKey(face, index);
                  const isSelected = selected.has(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-label={`Face ${index + 1}`}
                      aria-pressed={isSelected}
                      disabled={busy}
                      onClick={() => toggle(face, index)}
                      className={
                        "relative m-state m-press shrink-0 cursor-pointer rounded-full ring-2 ring-offset-2 ring-offset-primary disabled:cursor-not-allowed disabled:opacity-50 " +
                        (isSelected ? "ring-accent" : "ring-secondary/20 hover:ring-accent")
                      }
                    >
                      <FaceCrop cover={/** @type {any} */ (face?.cover || face)} size={56} alt="" />
                      {isSelected ? (
                        <span
                          className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full surface-secondary ring-2 ring-accent"
                          aria-hidden="true"
                        >
                          <Check size={12} />
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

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
              type="button"
              variant="accent"
              surface="secondary"
              loading={busy}
              disabled={selectedIds.length === 0 || busy}
              onClick={() => onRemove?.(selectedIds)}
            >
              <UserX size={ICON_SIZE.sm} aria-hidden="true" />
              {person?.name ? (
                <>
                  Remove from <InlinePill className="font-normal">{person.name}</InlinePill>
                </>
              ) : (
                "Remove from this person"
              )}
            </Button>
          </div>
        </div>
      )}
    </ModalCard>
  );
}

PersonFacesModal.propTypes = {
  open: PropTypes.bool.isRequired,
  person: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  }),
  faces: PropTypes.arrayOf(PropTypes.object),
  busy: PropTypes.bool,
  error: PropTypes.string,
  onClose: PropTypes.func,
  onRemove: PropTypes.func,
  overlayClassName: PropTypes.string,
};
