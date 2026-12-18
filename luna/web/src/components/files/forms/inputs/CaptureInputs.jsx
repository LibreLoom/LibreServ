import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Camera, Check, CheckCircle2, Redo2, Upload, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import ModalCard from "@libreloom/ui/components/cards/ModalCard.jsx";
import { apiErrorMessage } from "../../../../lib/api.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { allowedFileKinds } from "./fileKinds.js";

const inputClass =
  "w-full rounded-pill border-2 border-secondary/30 surface-primary px-4 py-2 text-base outline-none no-focus-outline focus:border-accent focus-visible:border-accent";

const DEFAULT_MAX_FILE_MB = 10;
const SCAN_INTERVAL_MS = 250;
const SIGNATURE_WIDTH = 600;
const SIGNATURE_HEIGHT = 200;

/**
 * Runs the responder's upload with busy and error state, so each input
 * shows progress and failures the way the single file question does.
 * @param {(file: File | Blob, questionId: string) => Promise<string>} upload
 * @param {string} questionId
 */
function useUploader(upload, questionId) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = useCallback(
    async (file) => {
      setBusy(true);
      setError("");
      try {
        const name = await upload(file, questionId);
        haptic("success");
        return name;
      } catch (err) {
        haptic("error");
        setError(apiErrorMessage(err, "Luna couldn't attach that file. Try again."));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [upload, questionId],
  );
  return { busy, error, setError, run };
}

/**
 * A drawn signature. Confirming uploads it as a PNG; the answer is the
 * uploaded file's name.
 * @param {{
 *   question: { id: string },
 *   value?: string,
 *   onChange: (value: string) => void,
 *   disabled?: boolean,
 *   id?: string,
 *   upload: (file: File | Blob, questionId: string) => Promise<string>,
 * }} props
 */
export function SignatureInput({ question, value, onChange, disabled = false, id, upload }) {
  const canvasRef = useRef(/** @type {HTMLCanvasElement | null} */ (null));
  const drawing = useRef(false);
  const last = useRef({ x: 0, y: 0 });
  const [hasInk, setHasInk] = useState(false);
  const { busy, error, setError, run } = useUploader(upload, question.id);
  const saved = typeof value === "string" && value !== "";

  const paintBackground = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d");
    if (!canvas || !ctx) return;
    // color-scan: ignore-next-line -- the signature is drawn and exported as a black-on-white image
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }, []);

  useEffect(() => {
    if (!saved) paintBackground();
  }, [saved, paintBackground]);

  function point(e) {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const sx = rect.width ? canvas.width / rect.width : 1;
    const sy = rect.height ? canvas.height / rect.height : 1;
    return { x: (e.clientX - rect.left) * sx, y: (e.clientY - rect.top) * sy };
  }

  function onDown(e) {
    if (disabled || busy) return;
    drawing.current = true;
    last.current = point(e);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const ctx = canvasRef.current?.getContext?.("2d");
    if (ctx) {
      // A tap leaves a dot.
      // color-scan: ignore-next-line -- the signature is drawn and exported as a black-on-white image
      ctx.fillStyle = "black";
      ctx.beginPath();
      ctx.arc(last.current.x, last.current.y, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    setHasInk(true);
  }

  function onMove(e) {
    if (!drawing.current) return;
    const ctx = canvasRef.current?.getContext?.("2d");
    const next = point(e);
    if (ctx) {
      // color-scan: ignore-next-line -- the signature is drawn and exported as a black-on-white image
      ctx.strokeStyle = "black";
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(last.current.x, last.current.y);
      ctx.lineTo(next.x, next.y);
      ctx.stroke();
    }
    last.current = next;
  }

  function onUp() {
    drawing.current = false;
  }

  function clear() {
    paintBackground();
    setHasInk(false);
    setError("");
  }

  async function confirm() {
    const canvas = canvasRef.current;
    if (!canvas || !hasInk) return;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) {
      setError("Luna couldn't save that signature. Try again.");
      return;
    }
    // A nameless Blob would reach Luna as "blob" with no extension, and Luna
    // only keeps uploads whose name ends in a known type. Name it as a PNG.
    const file = new File([blob], "signature.png", { type: "image/png" });
    const name = await run(file);
    if (name) onChange(name);
  }

  function redo() {
    setHasInk(false);
    setError("");
    onChange("");
  }

  if (saved) {
    return (
      <div className="m-late flex flex-wrap items-center gap-2" id={id}>
        <p className="flex items-center gap-2 text-sm text-primary">
          <CheckCircle2 size={ICON_SIZE.sm} aria-hidden="true" />
          Signature saved
        </p>
        <Button type="button" variant="outline" surface="secondary" disabled={disabled} onClick={redo}>
          <Redo2 size={ICON_SIZE.sm} aria-hidden="true" />
          Redo
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2" id={id}>
      <div className="overflow-hidden rounded-large-element border-2 border-secondary/30">
        <canvas
          ref={canvasRef}
          width={SIGNATURE_WIDTH}
          height={SIGNATURE_HEIGHT}
          className="block h-auto w-full cursor-crosshair"
          style={{ touchAction: "none" }}
          role="img"
          aria-label="Signature area"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        />
      </div>
      <p className="text-sm text-primary">Draw with a finger or mouse.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" surface="secondary" disabled={disabled || busy || !hasInk} onClick={clear}>
          <X size={ICON_SIZE.sm} aria-hidden="true" />
          Clear
        </Button>
        <Button type="button" variant="primary" surface="secondary" disabled={disabled || busy || !hasInk} onClick={confirm}>
          <Check size={ICON_SIZE.sm} aria-hidden="true" />
          {busy ? "Saving…" : "Use this signature"}
        </Button>
      </div>
      {error ? <InlineError>{error}</InlineError> : null}
    </div>
  );
}

SignatureInput.propTypes = {
  question: PropTypes.shape({ id: PropTypes.string.isRequired }).isRequired,
  value: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
  upload: PropTypes.func.isRequired,
};

/**
 * A code typed in or read by the camera, when the browser can scan.
 * @param {{
 *   question: { id: string },
 *   value?: string,
 *   onChange: (value: string) => void,
 *   disabled?: boolean,
 *   id?: string,
 * }} props
 */
export function BarcodeInput({ value, onChange, disabled = false, id }) {
  const [scanning, setScanning] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const videoRef = useRef(/** @type {HTMLVideoElement | null} */ (null));
  const canScan = typeof window !== "undefined" && "BarcodeDetector" in window;
  const BD = () => /** @type {any} */ (window).BarcodeDetector;

  useEffect(() => {
    if (!scanning) return undefined;
    let stopped = false;
    /** @type {any} */
    let timer = 0;
    /** @type {MediaStream | null} */
    let stream = null;

    function stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
    }

    (async () => {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const video = videoRef.current;
        if (video) {
          video.srcObject = s;
          await Promise.resolve(video.play?.()).catch(() => {});
        }
        const detector = new (BD())();
        let detecting = false;
        timer = setInterval(async () => {
          if (detecting || stopped || !videoRef.current) return;
          detecting = true;
          try {
            const found = await detector.detect(videoRef.current);
            const raw = found?.[0]?.rawValue;
            if (raw && !stopped) {
              stop();
              haptic("success");
              onChange(raw);
              setScanning(false);
            }
          } catch {
            // A frame that can't be read is skipped; the next poll tries again.
          } finally {
            detecting = false;
          }
        }, SCAN_INTERVAL_MS);
      } catch {
        if (stopped) return;
        stop();
        setCameraError("Luna could not use the camera. Type the code instead.");
        setScanning(false);
      }
    })();

    return stop;
    // onChange is read when a code is found; a new identity must not restart the camera.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          id={id}
          className={cn(inputClass, canScan && "w-auto min-w-48 flex-1")}
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          placeholder="Type the code"
          onChange={(e) => onChange(e.target.value)}
        />
        {canScan ? (
          <Button
            type="button"
            variant="outline"
            surface="secondary"
            disabled={disabled}
            onClick={() => {
              setCameraError("");
              setScanning(true);
            }}
          >
            <Camera size={ICON_SIZE.sm} aria-hidden="true" />
            Scan with camera
          </Button>
        ) : null}
      </div>
      {cameraError ? <InlineError>{cameraError}</InlineError> : null}
      <ModalCard open={scanning} title="Scan a code" onClose={() => setScanning(false)}>
        <div className="space-y-3">
          <video ref={videoRef} className="w-full rounded-large-element" playsInline muted aria-label="Camera view" />
          <p className="text-sm text-primary">Hold the code in front of the camera.</p>
        </div>
      </ModalCard>
    </div>
  );
}

BarcodeInput.propTypes = {
  question: PropTypes.shape({ id: PropTypes.string.isRequired }),
  value: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
};

/**
 * Several uploaded files. The answer is the list of uploaded names.
 * @param {{
 *   question: { id: string, config?: { maxFiles?: number, allowedFiles?: "images" | "pdf" | "both" | string[], maxFileMb?: number } },
 *   value?: string[],
 *   onChange: (value: string[]) => void,
 *   disabled?: boolean,
 *   id?: string,
 *   upload: (file: File | Blob, questionId: string) => Promise<string>,
 * }} props
 */
export function MultiFileInput({ question, value, onChange, disabled = false, id, upload }) {
  const config = question.config || {};
  const maxFiles = Number(config.maxFiles) > 0 ? Number(config.maxFiles) : Infinity;
  const maxMb = Number(config.maxFileMb) > 0 ? Number(config.maxFileMb) : DEFAULT_MAX_FILE_MB;
  const kinds = allowedFileKinds(config.allowedFiles);
  const allowed = kinds.exts;
  const names = Array.isArray(value) ? value : [];
  const inputRef = useRef(/** @type {HTMLInputElement | null} */ (null));
  const [labels, setLabels] = useState(/** @type {Record<string, string>} */ ({}));
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState("");
  const { busy, error, setError, run } = useUploader(upload, question.id);

  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setMessage("");
    setError("");
    if (names.length + files.length > maxFiles) {
      haptic("error");
      setMessage(`Pick up to ${maxFiles} files.`);
      return;
    }
    for (const f of files) {
      const ext = (f.name.split(".").pop() || "").toLowerCase();
      if (allowed.length && !allowed.includes(ext)) {
        haptic("error");
        setMessage(`${f.name} isn't an allowed file type. Allowed: ${allowed.join(", ")}.`);
        return;
      }
      if (f.size > maxMb * 1024 * 1024) {
        haptic("error");
        setMessage(`${f.name} is over ${maxMb} MB. Choose a smaller file.`);
        return;
      }
    }
    let next = names;
    const nextLabels = { ...labels };
    for (const f of files) {
      const name = await run(f);
      if (!name) break;
      next = [...next, name];
      nextLabels[name] = f.name;
      onChange(next);
    }
    setLabels(nextLabels);
  }

  function remove(name) {
    setMessage("");
    onChange(names.filter((n) => n !== name));
  }

  const full = names.length >= maxFiles;
  const off = disabled || busy;

  return (
    <div className="space-y-2" id={id}>
      <div
        data-testid="multi-file-drop"
        className={cn(
          "flex flex-col items-center gap-2 rounded-large-element border-2 border-dashed px-4 py-5 text-center m-state",
          dragging ? "border-accent" : "border-secondary/30",
        )}
        onDragOver={(e) => {
          e.preventDefault();
          if (!off) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!off) addFiles(e.dataTransfer?.files);
        }}
      >
        <p className="text-sm text-primary">Drop files here</p>
        <Button type="button" variant="outline" surface="secondary" disabled={off || full} onClick={() => inputRef.current?.click()}>
          <Upload size={ICON_SIZE.sm} aria-hidden="true" />
          {busy ? "Attaching…" : "Choose files"}
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={kinds.accept}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="multi-file-input"
          onChange={(e) => {
            const picked = Array.from(e.target.files || []);
            e.target.value = "";
            addFiles(picked);
          }}
        />
      </div>
      {names.length ? (
        <ul className="m-late space-y-1">
          {names.map((name) => (
            <li key={name} className="flex items-center justify-between gap-2 text-sm text-primary">
              <span className="min-w-0 truncate">{labels[name] || name}</span>
              <Button
                type="button"
                variant="ghost"
                surface="secondary"
                disabled={disabled}
                aria-label={`Remove ${labels[name] || name}`}
                onClick={() => remove(name)}
              >
                <X size={ICON_SIZE.sm} aria-hidden="true" />
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {message || error ? <InlineError>{message || error}</InlineError> : null}
    </div>
  );
}

MultiFileInput.propTypes = {
  question: PropTypes.shape({
    id: PropTypes.string.isRequired,
    config: PropTypes.object,
  }).isRequired,
  value: PropTypes.arrayOf(PropTypes.string),
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  id: PropTypes.string,
  upload: PropTypes.func.isRequired,
};
