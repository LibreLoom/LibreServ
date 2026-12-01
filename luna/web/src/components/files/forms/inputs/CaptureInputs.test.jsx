import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import { BarcodeInput, MultiFileInput, SignatureInput } from "./CaptureInputs.jsx";

const q = { id: "q1" };
const win = /** @type {any} */ (window);

function wrap(ui) {
  return render(<ShortcutsProvider>{ui}</ShortcutsProvider>);
}

describe("SignatureInput", () => {
  beforeEach(() => {
    const ctx = {
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(/** @type {any} */ (ctx));
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(new Blob(["png"], { type: "image/png" })),
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps buttons off until something is drawn, then uploads and reports the name", async () => {
    const upload = vi.fn().mockResolvedValue("sig-1.png");
    const onChange = vi.fn();
    render(<SignatureInput question={q} value="" onChange={onChange} upload={upload} />);
    expect(screen.getByText("Draw with a finger or mouse.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this signature" })).toBeDisabled();

    const canvas = screen.getByLabelText("Signature area");
    expect(canvas.style.touchAction).toBe("none");
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 30, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });

    fireEvent.click(screen.getByRole("button", { name: "Use this signature" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("sig-1.png"));
    expect(upload).toHaveBeenCalledTimes(1);
    // The server keeps an upload only when its name ends in a known type.
    expect(upload.mock.calls[0][0]).toBeInstanceOf(File);
    expect(upload.mock.calls[0][0].name).toBe("signature.png");
    expect(upload.mock.calls[0][0].type).toBe("image/png");
    expect(upload.mock.calls[0][1]).toBe("q1");
  });

  it("clears the drawing", () => {
    render(<SignatureInput question={q} value="" onChange={() => {}} upload={vi.fn()} />);
    const canvas = screen.getByLabelText("Signature area");
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: "Use this signature" })).toBeDisabled();
  });

  it("shows an error when the upload fails", async () => {
    const upload = vi.fn().mockRejectedValue(new Error("Server said no"));
    const onChange = vi.fn();
    render(<SignatureInput question={q} value="" onChange={onChange} upload={upload} />);
    fireEvent.pointerDown(screen.getByLabelText("Signature area"), { clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Use this signature" }));
    expect(await screen.findByText("Server said no")).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows Signature saved with Redo, which clears the answer", () => {
    const onChange = vi.fn();
    render(<SignatureInput question={q} value="sig-1.png" onChange={onChange} upload={vi.fn()} />);
    expect(screen.getByText("Signature saved")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(onChange).toHaveBeenCalledWith("");
  });
});

describe("BarcodeInput", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete win.BarcodeDetector;
    delete /** @type {any} */ (navigator).mediaDevices;
  });

  it("types a code and hides the scan button without BarcodeDetector", () => {
    const onChange = vi.fn();
    wrap(<BarcodeInput question={q} value="" onChange={onChange} />);
    expect(screen.queryByRole("button", { name: /Scan with camera/ })).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "ABC" } });
    expect(onChange).toHaveBeenCalledWith("ABC");
  });

  it("scans the first code, then stops the camera", async () => {
    vi.useFakeTimers();
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    const detect = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ rawValue: "12345" }]);
    win.BarcodeDetector = class {
      detect(...a) {
        return detect(...a);
      }
    };
    const onChange = vi.fn();
    wrap(<BarcodeInput question={q} value="" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: /Scan with camera/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(detect).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onChange).toHaveBeenCalledWith("12345");
    expect(stop).toHaveBeenCalled();
  });

  it("stops the camera when unmounted mid-scan", async () => {
    const stop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) },
    });
    win.BarcodeDetector = class {
      detect() {
        return Promise.resolve([]);
      }
    };
    const { unmount } = wrap(<BarcodeInput question={q} value="" onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Scan with camera/ }));
    await waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalled());
    await act(async () => {});
    unmount();
    expect(stop).toHaveBeenCalled();
  });

  it("explains when the camera is refused", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(new DOMException("no", "NotAllowedError")) },
    });
    win.BarcodeDetector = class {
      detect() {
        return Promise.resolve([]);
      }
    };
    wrap(<BarcodeInput question={q} value="" onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Scan with camera/ }));
    expect(await screen.findByText("Luna could not use the camera. Type the code instead.")).toBeInTheDocument();
  });
});

describe("MultiFileInput", () => {
  const file = (name, size = 10) => {
    const f = new File(["x"], name, { type: "image/png" });
    Object.defineProperty(f, "size", { value: size });
    return f;
  };

  it("uploads each picked file and reports the names in order", async () => {
    const upload = vi.fn().mockResolvedValueOnce("a.png").mockResolvedValueOnce("b.png");
    const onChange = vi.fn();
    render(<MultiFileInput question={q} value={[]} onChange={onChange} upload={upload} />);
    fireEvent.change(screen.getByTestId("multi-file-input"), {
      target: { files: [file("one.png"), file("two.png")] },
    });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(["a.png", "b.png"]));
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("accepts dropped files", async () => {
    const upload = vi.fn().mockResolvedValue("a.png");
    const onChange = vi.fn();
    render(<MultiFileInput question={q} value={[]} onChange={onChange} upload={upload} />);
    fireEvent.drop(screen.getByTestId("multi-file-drop"), { dataTransfer: { files: [file("one.png")] } });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(["a.png"]));
  });

  it("lists names and removes one", () => {
    const onChange = vi.fn();
    render(<MultiFileInput question={q} value={["a.png", "b.png"]} onChange={onChange} upload={vi.fn()} />);
    expect(screen.getByText("a.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
    expect(onChange).toHaveBeenCalledWith(["b.png"]);
  });

  it("refuses more than maxFiles", () => {
    const upload = vi.fn();
    render(
      <MultiFileInput
        question={{ id: "q1", config: { maxFiles: 2 } }}
        value={["a.png"]}
        onChange={() => {}}
        upload={upload}
      />,
    );
    fireEvent.change(screen.getByTestId("multi-file-input"), {
      target: { files: [file("one.png"), file("two.png")] },
    });
    expect(screen.getByText("Pick up to 2 files.")).toBeInTheDocument();
    expect(upload).not.toHaveBeenCalled();
  });

  it("refuses types outside allowedFiles and files over maxFileMb", () => {
    const upload = vi.fn();
    render(
      <MultiFileInput
        question={{ id: "q1", config: { allowedFiles: ["png"], maxFileMb: 1 } }}
        value={[]}
        onChange={() => {}}
        upload={upload}
      />,
    );
    const input = screen.getByTestId("multi-file-input");
    fireEvent.change(input, { target: { files: [file("doc.pdf")] } });
    expect(screen.getByText(/isn't an allowed file type/)).toBeInTheDocument();
    fireEvent.change(input, { target: { files: [file("big.png", 2 * 1024 * 1024)] } });
    expect(screen.getByText(/over 1 MB/)).toBeInTheDocument();
    expect(upload).not.toHaveBeenCalled();
  });

  it("maps the builder's allowedFiles enum to real extensions", async () => {
    const upload = vi.fn().mockResolvedValue("0123456789abcdef.png");
    render(
      <MultiFileInput question={{ id: "q1", config: { allowedFiles: "images" } }} value={[]} onChange={() => {}} upload={upload} />,
    );
    const input = screen.getByTestId("multi-file-input");
    expect(input.getAttribute("accept")).toContain("image/png");
    fireEvent.change(input, { target: { files: [file("doc.pdf")] } });
    expect(screen.getByText(/isn't an allowed file type/)).toBeInTheDocument();
    expect(upload).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [file("pic.png")] } });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("shows an upload failure", async () => {
    const upload = vi.fn().mockRejectedValue(new Error("Upload broke"));
    render(<MultiFileInput question={q} value={[]} onChange={() => {}} upload={upload} />);
    fireEvent.change(screen.getByTestId("multi-file-input"), { target: { files: [file("one.png")] } });
    expect(await screen.findByText("Upload broke")).toBeInTheDocument();
  });
});
