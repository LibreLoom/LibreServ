import { Trash2 } from "lucide-react";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";

/**
 * The one confirmation for a staged bulk delete. `danger-undoable` is right
 * because nothing leaves the file until the frame's Save runs: the dialog
 * says what the delete removes and the space it frees, and Undo stays
 * available afterwards.
 *
 * @param {{
 *   open: boolean,
 *   onClose?: () => void,
 *   onConfirm?: () => void,
 *   loading?: boolean,
 *   title: string,
 *   children?: import("react").ReactNode,
 * }} props
 */
export default function DeleteConfirm({
  open,
  onClose,
  onConfirm,
  loading = false,
  title,
  children,
}) {
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      onConfirm={onConfirm}
      loading={loading}
      variant="danger-undoable"
      overlayClassName={NESTED_OVERLAY_CLASS}
      title={title}
      confirmLabel="Delete from backup"
      confirmIcon={Trash2}
    >
      {children}
    </ConfirmModal>
  );
}
