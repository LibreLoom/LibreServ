import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import PhotoEditor from "./PhotoEditor.jsx";
import {
  DEFAULT_EDITS,
  applyToneToPixels,
  canOverwriteOriginal,
  computeOutputDimensions,
  cropContextBounds,
  cropForAspect,
  exportSpecForName,
  flipCrop,
  hasEdits,
  isEditablePhoto,
  resolveToneParams,
  resizeCropRect,
  rotateCrop90,
  straightenCoverScale,
} from "./photoEditorMath.js";

vi.mock("../../lib/api.js", async (importOriginal) => {
  const actual = /** @type {Record<string, unknown>} */ (await importOriginal());
  return {
    ...actual,
    apiFetch: vi.fn(),
    postForm: vi.fn(),
  };
});

import { apiFetch, postForm } from "../../lib/api.js";

describe("photoEditorMath", () => {
  it("detects editable photos and overwritable formats", () => {
    expect(isEditablePhoto({ drive_id: "d1", path: "a.jpg", name: "a.jpg", kind: "image" })).toBe(true);
    expect(isEditablePhoto({ drive_id: "d1", path: "a.heic", name: "a.heic", kind: "image" })).toBe(true);
    expect(isEditablePhoto({ drive_id: "d1", path: "a.mp4", name: "a.mp4", kind: "video" })).toBe(false);
    expect(canOverwriteOriginal("sunset.jpg")).toBe(true);
    expect(canOverwriteOriginal("logo.png")).toBe(true);
    expect(canOverwriteOriginal("shot.webp")).toBe(true);
    expect(canOverwriteOriginal("iphone.heic")).toBe(false);
    expect(canOverwriteOriginal("loop.gif")).toBe(false);
  });

  it("picks export format and copy filenames", () => {
    expect(exportSpecForName("beach.jpg", false)).toMatchObject({
      mime: "image/jpeg",
      filename: "beach.jpg",
    });
    expect(exportSpecForName("beach.jpg", true)).toMatchObject({
      mime: "image/jpeg",
      filename: "beach (edited).jpg",
    });
    expect(exportSpecForName("diagram.png", true)).toMatchObject({
      mime: "image/png",
      filename: "diagram (edited).png",
    });
    expect(exportSpecForName("IMG_001.HEIC", true)).toMatchObject({
      mime: "image/jpeg",
      filename: "IMG_001 (edited).jpg",
    });
  });

  it("computes rotated and cropped output dimensions", () => {
    const rotated = { ...DEFAULT_EDITS, rotation: /** @type {90} */ (90) };
    expect(computeOutputDimensions(4000, 3000, rotated)).toEqual({ width: 3000, height: 4000 });
    expect(hasEdits(DEFAULT_EDITS)).toBe(false);
    expect(hasEdits(rotated)).toBe(true);

    const cropped = {
      ...DEFAULT_EDITS,
      crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
    };
    expect(computeOutputDimensions(2000, 1000, cropped)).toEqual({ width: 1000, height: 500 });
  });

  it("computes straighten cover scale and Lightroom crop context bounds", () => {
    expect(straightenCoverScale(1000, 1000, 0)).toBe(1);
    expect(straightenCoverScale(1000, 1000, 45)).toBeCloseTo(Math.SQRT2, 5);
    expect(straightenCoverScale(2000, 1000, 10)).toBeGreaterThan(1.3);

    const flat = cropContextBounds(1600, 900, DEFAULT_EDITS);
    expect(flat.frameLeft).toBeCloseTo(0, 5);
    expect(flat.frameWidth).toBeCloseTo(1, 5);

    const tilted = cropContextBounds(1600, 900, { ...DEFAULT_EDITS, straighten: 15 });
    expect(tilted.bboxW).toBeGreaterThan(tilted.fullW);
    expect(tilted.bboxH).toBeGreaterThan(tilted.fullH);
    expect(tilted.frameLeft).toBeGreaterThan(0);
    expect(tilted.frameTop).toBeGreaterThan(0);
    expect(tilted.frameWidth).toBeLessThan(1);
    expect(tilted.frameHeight).toBeLessThan(1);
  });

  it("rotates, flips, fits aspect ratios, and resizes crop rects inside bounds", () => {
    const rect = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
    const cw = rotateCrop90(rect, "cw");
    expect(cw.x).toBeCloseTo(0.4, 5);
    expect(cw.y).toBeCloseTo(0.1, 5);
    expect(cw.w).toBeCloseTo(0.4, 5);
    expect(cw.h).toBeCloseTo(0.3, 5);

    const flipped = flipCrop(rect, "h");
    expect(flipped.x).toBeCloseTo(0.6, 5);

    const square = cropForAspect({ x: 0, y: 0, w: 1, h: 1 }, 1, 1600, 800);
    expect(square.w).toBeCloseTo(0.5, 5);
    expect(square.h).toBeCloseTo(1, 5);
    expect(square.x).toBeCloseTo(0.25, 5);

    const moved = resizeCropRect(square, "move", 0.5, 0, 1, 1600, 800);
    expect(moved.x).toBeCloseTo(0.5, 5);
    expect(moved.w).toBeCloseTo(0.5, 5);
  });

  it("applies pixel tone adjustments deterministically and supports bipolar vignette", () => {
    const pixels = new Uint8ClampedArray([100, 120, 140, 255]);
    const mono = resolveToneParams({ ...DEFAULT_EDITS, filter: "mono" });
    applyToneToPixels(pixels, mono);
    expect(pixels[0]).toBe(pixels[1]);
    expect(pixels[1]).toBe(pixels[2]);
    expect(pixels[3]).toBe(255);

    expect(resolveToneParams({ ...DEFAULT_EDITS, vignette: 60 }).vignette).toBe(60);
    expect(resolveToneParams({ ...DEFAULT_EDITS, vignette: -60 }).vignette).toBe(-60);
    expect(resolveToneParams({ ...DEFAULT_EDITS, vignette: -150 }).vignette).toBe(-100);
    expect(hasEdits({ ...DEFAULT_EDITS, vignette: -25 })).toBe(true);
  });
});

describe("PhotoEditor", () => {
  const samplePhoto = {
    drive_id: "d1",
    path: "Trips/sunset.jpg",
    name: "sunset.jpg",
    kind: "image",
    width: 800,
    height: 600,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiFetch).mockResolvedValue(
      /** @type {any} */ ({
        ok: true,
        blob: async () => new Blob(["fake"], { type: "image/jpeg" }),
      }),
    );
    vi.mocked(postForm).mockResolvedValue({ name: "sunset.jpg" });
    globalThis.URL.createObjectURL = vi.fn(() => "blob:photo-editor-test");
    globalThis.URL.revokeObjectURL = vi.fn();

    // Stub Image loading for jsdom
    class MockImage {
      constructor() {
        this.naturalWidth = 800;
        this.naturalHeight = 600;
        this.width = 800;
        this.height = 600;
        this.onload = null;
        this.onerror = null;
      }
      set src(_value) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", MockImage);
  });

  function renderEditor(props = {}) {
    return render(
      <ShortcutsProvider>
        <ToastProvider>
          <PhotoEditor
            photo={samplePhoto}
            src="/api/v1/drives/d1/files/content?path=Trips%2Fsunset.jpg"
            onClose={vi.fn()}
            {...props}
          />
        </ToastProvider>
      </ShortcutsProvider>,
    );
  }

  it("renders tools, switches tabs, rotates, and guards unsaved edits on close", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderEditor({ onClose });

    expect(screen.getByRole("dialog", { name: "Edit sunset.jpg" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("800 x 600")).toBeInTheDocument();
    });

    // Save stays disabled until an edit is made.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Switch to Crop and rotate right -> dimensions swap to 600 x 800.
    await user.click(screen.getByRole("radio", { name: "Crop" }));
    await user.click(screen.getByRole("button", { name: "Rotate right" }));
    expect(screen.getByText("600 x 800")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    // Cancel with unsaved edits asks to discard.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Discard your edits?")).toBeInTheDocument();
  });

  it("forces copy mode with a clear notice for non-overwritable formats", async () => {
    renderEditor({
      photo: { ...samplePhoto, path: "IMG_1.HEIC", name: "IMG_1.HEIC" },
    });

    expect(screen.getByRole("button", { name: "Save copy" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(
      screen.getByText("Saves as a new JPEG copy so the original file stays untouched."),
    ).toBeInTheDocument();
  });
});
