import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import FilePickerModal from "./FilePickerModal.jsx";
import { useFileSource } from "../../lib/fileSource.jsx";
import { deliverToFileInput, pickedAsFile } from "../../lib/pickedFile.js";

const NO_OPTIONS = Object.freeze({});

/** Accept list from the File System Access picker options browser-fs-access builds. */
function acceptFromPickerOptions(options) {
  const parts = [];
  for (const type of options?.types || []) {
    for (const [mime, extensions] of Object.entries(type?.accept || {})) {
      if (mime && mime !== "*/*") parts.push(mime);
      if (Array.isArray(extensions)) {
        for (const ext of extensions) {
          if (typeof ext !== "string" || !ext) continue;
          parts.push(ext.startsWith(".") ? ext : `.${ext}`);
        }
      }
    }
  }
  return [...new Set(parts)].join(",");
}

function abortError(win) {
  const DomExceptionCtor = /** @type {any} */ (win).DOMException;
  if (typeof DomExceptionCtor === "function") {
    return new DomExceptionCtor("The user aborted a request.", "AbortError");
  }
  const error = new Error("The user aborted a request.");
  error.name = "AbortError";
  return error;
}

/** @param {{ accept?: string, multiple?: boolean }} input */
function optionsFor(input, base, resolve) {
  const dynamic = typeof resolve === "function" ? (resolve(input) || {}) : {};
  const accept = dynamic.accept !== undefined
    ? dynamic.accept
    : (input.accept || base.accept || "");
  return {
    ...base,
    ...dynamic,
    accept,
    ...(dynamic.title === undefined && !base.title ? { title: "Choose a file" } : {}),
    ...(dynamic.confirmLabel === undefined && !base.confirmLabel
      ? { confirmLabel: "Use file" }
      : {}),
  };
}

/**
 * Route an editor's own file dialog through Luna's picker.
 *
 * Editors ask for a file in one of two ways: a hidden file input, or the File
 * System Access picker (`showOpenFilePicker`). A capture listener on the
 * editor document intercepts the first; an optional wrapper intercepts the
 * second. Either way FilePickerModal collects the file and the editor's own
 * insert path runs unchanged with the result.
 *
 * @param {{
 *   driveId: string,
 *   initialPath?: string,
 *   enabled?: boolean,
 *   listenDocument?: boolean,
 *   patchFileSystemPicker?: boolean,
 *   iframeDocument?: Document | null,
 *   options?: Partial<{
 *     title: string,
 *     accept: string,
 *     blockedLabel: string,
 *     invalidMessage: string,
 *     note: string,
 *     confirmLabel: string,
 *   }>,
 *   resolveOptions?: ((input: { accept?: string, multiple?: boolean }) => Partial<{
 *     title: string,
 *     accept: string,
 *     blockedLabel: string,
 *     invalidMessage: string,
 *     note: string,
 *     confirmLabel: string,
 *   }> | null) | null,
 * }} props
 */
export default function EditorFilePicker({
  driveId,
  initialPath = "",
  enabled = true,
  listenDocument = false,
  patchFileSystemPicker = false,
  iframeDocument = null,
  options = NO_OPTIONS,
  resolveOptions = null,
}) {
  const source = useFileSource();
  const [target, setTarget] = useState(
    /** @type {{ input: HTMLInputElement | null, fs: boolean, options: object } | null} */ (null),
  );
  const configRef = useRef({ options, resolveOptions });
  configRef.current = { options, resolveOptions };
  const fsPendingRef = useRef(
    /** @type {{ resolve: (handles: any[]) => void, reject: (error: any) => void } | null} */ (null),
  );

  const handleClick = useCallback((event) => {
    if (event.defaultPrevented) return;
    const input = /** @type {HTMLInputElement | null} */ (
      event.target && event.target.tagName === "INPUT" ? event.target : null
    );
    if (!input || String(input.type).toLowerCase() !== "file") return;
    if (input.dataset?.lunaPickerInput === "true" || input.disabled) return;
    event.preventDefault();
    const { options: base, resolveOptions: resolve } = configRef.current;
    setTarget({
      input,
      fs: false,
      options: optionsFor(input, base, resolve),
    });
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const docs = [];
    if (listenDocument && typeof document !== "undefined") docs.push(document);
    if (iframeDocument) docs.push(iframeDocument);
    if (docs.length === 0) return undefined;
    docs.forEach((doc) => doc.addEventListener("click", handleClick, true));
    return () => docs.forEach((doc) => doc.removeEventListener("click", handleClick, true));
  }, [enabled, listenDocument, iframeDocument, handleClick]);

  useEffect(() => {
    if (!enabled || !patchFileSystemPicker || typeof window === "undefined") return undefined;
    const win = /** @type {any} */ (window);
    const original = win.showOpenFilePicker;
    if (typeof original !== "function") return undefined;
    /** @param {any} pickerOptions */
    const wrapped = (pickerOptions) => new Promise((resolve, reject) => {
      if (fsPendingRef.current) {
        const previous = fsPendingRef.current;
        fsPendingRef.current = null;
        previous.reject(abortError(win));
      }
      const { options: base, resolveOptions: resolveBase } = configRef.current;
      const input = {
        accept: acceptFromPickerOptions(pickerOptions),
        multiple: Boolean(pickerOptions?.multiple),
      };
      fsPendingRef.current = { resolve, reject };
      setTarget({
        input: null,
        fs: true,
        options: optionsFor(input, base, resolveBase),
      });
    });
    try {
      win.showOpenFilePicker = wrapped;
    } catch {
      return undefined;
    }
    return () => {
      if (win.showOpenFilePicker === wrapped) {
        try {
          win.showOpenFilePicker = original;
        } catch {
          // Leave the wrapper in place if the browser made the property
          // read-only after it changed hands; it only forwards to Luna.
        }
      }
      if (fsPendingRef.current) {
        const pending = fsPendingRef.current;
        fsPendingRef.current = null;
        pending.reject(abortError(win));
      }
    };
  }, [enabled, patchFileSystemPicker]);

  if (!target) return null;

  return (
    <FilePickerModal
      driveId={driveId}
      initialPath={initialPath}
      {...target.options}
      onPick={async (picked) => {
        if (target.fs) {
          const file = await pickedAsFile(picked, source, window);
          const pending = fsPendingRef.current;
          fsPendingRef.current = null;
          pending?.resolve([{
            kind: "file",
            name: file.name,
            getFile: async () => file,
          }]);
          return;
        }
        const input = /** @type {HTMLInputElement} */ (target.input);
        const win = input.ownerDocument?.defaultView || window;
        const file = await pickedAsFile(picked, source, win);
        deliverToFileInput(input, file, win);
      }}
      onClose={() => {
        if (target.fs) {
          const pending = fsPendingRef.current;
          fsPendingRef.current = null;
          pending?.reject(abortError(window));
        }
        setTarget(null);
      }}
    />
  );
}

EditorFilePicker.propTypes = {
  driveId: PropTypes.string.isRequired,
  initialPath: PropTypes.string,
  enabled: PropTypes.bool,
  listenDocument: PropTypes.bool,
  patchFileSystemPicker: PropTypes.bool,
  iframeDocument: PropTypes.instanceOf(Document),
  options: PropTypes.object,
  resolveOptions: PropTypes.func,
};
