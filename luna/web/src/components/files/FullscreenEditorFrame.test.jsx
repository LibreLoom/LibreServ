import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Settings } from "lucide-react";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import FullscreenEditorFrame from "./FullscreenEditorFrame.jsx";

/**
 * The chrome picks desktop or mobile from matchMedia (the test setup's stub
 * matches min-width queries, so a plain render is desktop). This flips it to
 * the phone branch, the same way FileViewer.test.jsx does. Reduced motion
 * stays off, so the pill's width animation is the code path under test.
 */
function stubPhoneViewport() {
  vi.stubGlobal("matchMedia", (query) => ({
    matches:
      !String(query).includes("min-width: 768px") &&
      !String(query).includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

/**
 * Mount the frame with a stub editor body. `api` collects the save contract
 * the frame hands its child, so a test can report dirty state and register a
 * save thunk.
 */
function renderFrame({ canWrite = true, onClose = vi.fn() } = {}) {
  /** @type {Record<string, any>} */
  const api = {};
  const view = render(
    <ToastProvider>
      <FullscreenEditorFrame
        name="Letter.docx"
        sessionKey="session-1"
        canWrite={canWrite}
        onClose={onClose}
      >
        {(editorApi) => {
          Object.assign(api, editorApi);
          return <div data-testid="editor-body" />;
        }}
      </FullscreenEditorFrame>
    </ToastProvider>,
  );
  return { ...view, api, onClose };
}

/** The mobile topbar. */
function topbar() {
  return /** @type {HTMLElement} */ (document.querySelector('[data-slot="editor-topbar"]'));
}

/** Open the mobile three-dot menu (only rendered when extra menuItems exist). */
async function openMenu() {
  await userEvent.click(within(topbar()).getByRole("button", { name: "Document options" }));
  return screen.findByRole("menu", { name: "Document options" });
}

/** Close the editor from the mobile topbar's Close button. */
async function closeFromTopbar() {
  await userEvent.click(within(topbar()).getByRole("button", { name: "Close editor" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FullscreenEditorFrame mobile save status", () => {
  it("shows Unsaved in the Save button tooltip when dirty, never a clock time", async () => {
    stubPhoneViewport();
    const { api } = renderFrame();

    const saveButton = within(topbar()).getByRole("button", { name: "Save" });
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveAttribute("data-variant", "ghost");
    const status = document.getElementById(/** @type {string} */ (saveButton.getAttribute("aria-describedby")));
    expect(status).toHaveTextContent("Saved");

    act(() => api.onRegisterSave(vi.fn(async () => true)));
    act(() => api.onSaveStateChange(true));
    expect(saveButton).toBeEnabled();
    expect(saveButton).toHaveAttribute("data-variant", "primary");
    expect(status).toHaveTextContent("Unsaved");

    fireEvent.keyDown(document, { key: "Tab" });
    act(() => saveButton.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Unsaved");
    expect(tooltip.textContent).not.toMatch(/\d{1,2}:\d{2}|just now/i);

    act(() => api.onSaveStateChange(false));
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveAttribute("data-variant", "ghost");
  });

  it("enables Save in the topbar only while there are changes, and runs the save", async () => {
    stubPhoneViewport();
    const { api } = renderFrame();
    const save = vi.fn(async () => true);
    act(() => api.onRegisterSave(save));

    const saveButton = within(topbar()).getByRole("button", { name: "Save" });
    expect(saveButton).toBeDisabled();

    act(() => api.onSaveStateChange(true));
    expect(saveButton).toBeEnabled();
    await userEvent.click(saveButton);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("marks Save busy while a save is in flight, then closes when it finishes", async () => {
    stubPhoneViewport();
    const { api, onClose } = renderFrame();

    /** @type {(value?: unknown) => void} */
    let finishSave = () => {};
    const save = vi.fn(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    act(() => api.onRegisterSave(save));
    act(() => api.onSaveStateChange(true));

    await closeFromTopbar();
    await userEvent.click(await screen.findByRole("button", { name: "Save and close" }));

    expect(save).toHaveBeenCalledTimes(1);
    const saveButton = within(topbar()).getByRole("button", { name: "Save" });
    expect(saveButton).toHaveAttribute("aria-busy", "true");

    await act(async () => {
      api.onSaveStateChange(false);
      finishSave(true);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the editor open if Cancel starts closing the guard before the save finishes", async () => {
    stubPhoneViewport();
    const { api, onClose } = renderFrame();
    /** @type {(value?: unknown) => void} */
    let finishSave = () => {};
    act(() => api.onRegisterSave(() => new Promise((resolve) => { finishSave = resolve; })));
    act(() => api.onSaveStateChange(true));

    await closeFromTopbar();
    await userEvent.click(await screen.findByRole("button", { name: "Save and close" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {
      api.onSaveStateChange(false);
      finishSave(true);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(within(topbar()).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("closes the document when a save lands while the guard is open", async () => {
    stubPhoneViewport();
    const { api, onClose } = renderFrame();
    act(() => api.onRegisterSave(vi.fn(async () => true)));
    act(() => api.onSaveStateChange(true));

    await closeFromTopbar();
    await screen.findByRole("button", { name: "Save and close" });
    act(() => api.onSaveStateChange(false));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows a failed save's message and keeps the guard open", async () => {
    stubPhoneViewport();
    const { api } = renderFrame();

    act(() =>
      api.onRegisterSave(
        vi.fn(async () => {
          throw new Error("EuroOffice couldn't save this file.");
        }),
      ),
    );
    act(() => api.onSaveStateChange(true));

    await closeFromTopbar();
    await userEvent.click(await screen.findByRole("button", { name: "Save and close" }));

    await waitFor(() =>
      expect(screen.getAllByText("EuroOffice couldn't save this file.").length).toBeGreaterThan(0),
    );
    expect(screen.getByText("Document unsaved")).toBeInTheDocument();
  });

  it("hides Save in a view-only session while keeping Close in the topbar", () => {
    stubPhoneViewport();
    renderFrame({ canWrite: false });
    const bar = within(topbar());
    expect(bar.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(bar.getByRole("button", { name: "Close editor" })).toBeInTheDocument();
    expect(bar.queryByRole("button", { name: "Document options" })).not.toBeInTheDocument();
  });
});

describe("FullscreenEditorFrame mobile bar", () => {
  it("shows filename, Save and Close directly with no three-dot menu by default", () => {
    stubPhoneViewport();
    renderFrame();

    const bar = within(topbar());
    expect(bar.getByText("Letter.docx")).toBeInTheDocument();
    expect(bar.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Save",
      "Close editor",
    ]);
    expect(bar.queryByRole("button", { name: "Document options" })).not.toBeInTheDocument();
  });

  it("places Share, Save and Close directly in the topbar in desktop rail order", async () => {
    stubPhoneViewport();
    const onShare = vi.fn();
    render(
      <ToastProvider>
        <FullscreenEditorFrame name="Letter.docx" sessionKey="s" onShare={onShare} onClose={vi.fn()}>
          {() => <div />}
        </FullscreenEditorFrame>
      </ToastProvider>,
    );

    const bar = within(topbar());
    expect(bar.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Share",
      "Save",
      "Close editor",
    ]);
    expect(bar.queryByRole("button", { name: "Document options" })).not.toBeInTheDocument();

    await userEvent.click(bar.getByRole("button", { name: "Share" }));
    expect(onShare).toHaveBeenCalledTimes(1);
    expect(onShare).toHaveBeenCalledWith();
  });

  it("shows extra editor menuItems in a three-dot menu beside Share, Save and Close", async () => {
    stubPhoneViewport();
    const onSettings = vi.fn();
    const onSync = vi.fn();
    render(
      <ToastProvider>
        <FullscreenEditorFrame
          name="Fastmail.lunamailbak"
          sessionKey="s"
          onShare={vi.fn()}
          menuItems={[
            { value: "settings", label: "Settings", icon: Settings, onSelect: onSettings },
            { value: "sync", label: "Sync now", onSelect: onSync },
          ]}
          onClose={vi.fn()}
        >
          {() => <div />}
        </FullscreenEditorFrame>
      </ToastProvider>,
    );

    const bar = within(topbar());
    expect(bar.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Document options",
      "Share",
      "Save",
      "Close editor",
    ]);

    const menu = await openMenu();
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(/^Settings/);
    expect(items[1]).toHaveTextContent(/^Sync now/);

    await userEvent.click(within(menu).getByRole("menuitem", { name: /^Sync now/ }));
    expect(onSync).toHaveBeenCalledTimes(1);
    expect(onSettings).not.toHaveBeenCalled();
  });

  it("closes through the unsaved-changes guard from the topbar's Close button", async () => {
    stubPhoneViewport();
    const { api, onClose } = renderFrame();

    act(() => api.onSaveStateChange(true));
    await closeFromTopbar();

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Document unsaved")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Close anyway" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes straight away when there is nothing unsaved", async () => {
    stubPhoneViewport();
    const { onClose } = renderFrame();

    await closeFromTopbar();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Document unsaved")).not.toBeInTheDocument();
  });
});

describe("FullscreenEditorFrame desktop rail", () => {
  it("keeps the book-spine rail with Save, Close and the filename", () => {
    renderFrame();

    const rail = /** @type {HTMLElement} */ (document.querySelector('[data-slot="editor-rail"]'));
    expect(rail).toBeInTheDocument();
    expect(within(rail).getByText("Letter.docx")).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Close editor" })).toBeInTheDocument();
    // The phone bar is not drawn on desktop.
    expect(document.querySelector('[data-slot="editor-topbar"]')).not.toBeInTheDocument();
  });

  it("shows the full filename in the shared tooltip, not a native title", async () => {
    renderFrame();

    const rail = /** @type {HTMLElement} */ (document.querySelector('[data-slot="editor-rail"]'));
    const filename = within(rail).getByText("Letter.docx");
    expect(filename).not.toHaveAttribute("title");
    await userEvent.hover(filename);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Letter.docx");
  });

  it("puts the save state in the Save button's tooltip", async () => {
    const { api } = renderFrame();

    // Register a save thunk first: without one the button stays disabled and
    // a disabled button cannot take focus to open its tooltip.
    act(() => api.onRegisterSave(vi.fn(async () => true)));
    act(() => api.onSaveStateChange(true));

    const saveButton = screen.getByRole("button", { name: "Save" });
    expect(saveButton).toBeEnabled();

    // Tooltip opens on *keyboard* focus only — mouse focus must never pop a
    // hint — and it decides that from the last input modality, so a bare
    // .focus() is deliberately not enough. Press a key first, as a person
    // tabbing to the button would.
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => saveButton.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Unsaved");
  });

  it("calls onShare with no arguments from the desktop rail Share button", async () => {
    const onShare = vi.fn();
    render(
      <ToastProvider>
        <FullscreenEditorFrame name="Letter.docx" sessionKey="s" onShare={onShare} onClose={vi.fn()}>
          {() => <div />}
        </FullscreenEditorFrame>
      </ToastProvider>,
    );

    const rail = /** @type {HTMLElement} */ (document.querySelector('[data-slot="editor-rail"]'));
    await userEvent.click(within(rail).getByRole("button", { name: "Share" }));
    expect(onShare).toHaveBeenCalledTimes(1);
    expect(onShare).toHaveBeenCalledWith();
  });
});
