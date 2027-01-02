import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { ChevronDown, FolderPlus, Plus } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import { cn } from "@libreloom/ui/lib/utils.js";
import { createUseCounts, orderCreateKinds } from "../../lib/createUsage.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { useShortcut } from "@libreloom/ui/context/ShortcutsContext.jsx";
import ToastContext from "@libreloom/ui/context/ToastContext.jsx";

/** @type {import("../../lib/createKinds.js").CreateKind[]} */
const EMPTY_KINDS = [];

/**
 * Lightweight descriptor for folder-only pickers so they never pull the full
 * create catalog and blank file templates into the initial bundle.
 * @type {import("../../lib/createKinds.js").CreateKind}
 */
const FOLDER_KIND = {
  id: "folder",
  label: "Folder",
  group: "Organize",
  icon: FolderPlus,
  action: "mkdir",
  title: "New folder",
  nameLabel: "Name for this folder",
  placeholder: "e.g. Holiday photos",
  confirmLabel: "Create folder",
  defaultName: "",
};

/** @type {typeof import("../../lib/createKinds.js") | null} */
let cachedKindsModule = null;
/** @type {Promise<typeof import("../../lib/createKinds.js")> | null} */
let pendingKindsModule = null;

function loadCreateKinds() {
  if (cachedKindsModule) return Promise.resolve(cachedKindsModule);
  pendingKindsModule ||= import("../../lib/createKinds.js").then(
    (mod) => {
      cachedKindsModule = mod;
      return mod;
    },
    (err) => {
      pendingKindsModule = null;
      throw err;
    },
  );
  return pendingKindsModule;
}

/**
 * One New button that opens a growing list of create kinds.
 *
 * The list puts what this device creates most in the last week first, then
 * the rest alphabetically. A single kind (folder-only pickers) skips the menu
 * and goes straight to that action.
 *
 * @param {{
 *   onPick: (kind: import("../../lib/createKinds.js").CreateKind) => void,
 *   ids?: string[],
 *   allowPrivate?: boolean,
 *   surface?: "primary" | "secondary",
 * }} props
 */
export default function NewItemMenu({ onPick, ids, allowPrivate = false, surface = "secondary" }) {
  const folderOnly = Boolean(ids && ids.length === 1 && ids[0] === "folder");
  const toast = useContext(ToastContext);
  const [kindsModule, setKindsModule] = useState(() => cachedKindsModule);
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState(() => createUseCounts());
  const mountedRef = useRef(true);
  const openingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openingRef.current = false;
    };
  }, []);

  const kinds = useMemo(() => {
    if (folderOnly) return [FOLDER_KIND];
    if (!kindsModule) return EMPTY_KINDS;
    return kindsModule.createKindsFor(ids, allowPrivate);
  }, [folderOnly, kindsModule, ids, allowPrivate]);
  const single = kinds.length === 1 ? kinds[0] : null;

  const options = useMemo(
    () =>
      orderCreateKinds(kinds, counts).map((kind) => ({
        value: kind.id,
        label: kind.label,
        icon: kind.icon,
      })),
    [kinds, counts],
  );

  const openAfterLoad = useCallback(() => {
    if (openingRef.current) return;
    openingRef.current = true;
    haptic("light");
    void loadCreateKinds()
      .then((mod) => {
        openingRef.current = false;
        if (!mountedRef.current) return;
        setKindsModule(mod);
        const loaded = mod.createKindsFor(ids, allowPrivate);
        if (loaded.length === 1) {
          onPick(loaded[0]);
          return;
        }
        setCounts(createUseCounts());
        setOpen(true);
      })
      .catch(() => {
        openingRef.current = false;
        if (!mountedRef.current) return;
        toast?.addToast({
          type: "error",
          message: "Couldn't open the new item menu.",
          description: "Check your connection and try again.",
        });
      });
  }, [ids, allowPrivate, onPick, toast]);

  function pickKind(kind) {
    haptic("selection");
    onPick(kind);
  }

  function handleOpenChange(nextOpen) {
    if (nextOpen) setCounts(createUseCounts());
    setOpen(nextOpen);
  }

  function toggle() {
    if (single) {
      pickKind(single);
      return;
    }
    if (!kindsModule) {
      openAfterLoad();
      return;
    }
    haptic("light");
    // Read the week's counts again so a creation since the last open counts.
    if (!open) setCounts(createUseCounts());
    setOpen((o) => !o);
  }

  useShortcut("n", toggle, { label: "New file or folder", group: "Files" });

  if (single) {
    return (
      <Button
        variant="outline"
        surface={surface}
        size="sm"
        type="button"
        haptic={false}
        aria-label={`New ${single.label.toLowerCase()}`}
        onClick={toggle}
      >
        <single.icon size={ICON_SIZE.sm} aria-hidden="true" />
        {`New ${single.label.toLowerCase()}`}
      </Button>
    );
  }

  return (
    <Dropdown
      menu
      menuLabel="New"
      options={options}
      value=""
      open={open}
      onOpenChange={handleOpenChange}
      onChange={(id) => {
        const kind = kinds.find((k) => k.id === id);
        if (kind) onPick(kind);
      }}
      renderTrigger={({ open: isOpen, toggle: dropdownToggle, onKeyDown }) => (
        <Button
          variant="outline"
          surface={surface}
          size="sm"
          type="button"
          haptic={false}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-label="New"
          onClick={() => {
            if (!kindsModule) {
              openAfterLoad();
              return;
            }
            dropdownToggle();
          }}
          onKeyDown={(event) => {
            if (!kindsModule && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              openAfterLoad();
              return;
            }
            onKeyDown(event);
          }}
        >
          <Plus size={ICON_SIZE.sm} aria-hidden="true" />
          New
          <ChevronDown
            size={ICON_SIZE.sm}
            aria-hidden="true"
            className={cn(
              "m-indicator ",
              isOpen ? "rotate-180" : "rotate-0",
            )}
          />
        </Button>
      )}
    />
  );
}

NewItemMenu.propTypes = {
  onPick: PropTypes.func.isRequired,
  ids: PropTypes.arrayOf(PropTypes.string),
  allowPrivate: PropTypes.bool,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};
