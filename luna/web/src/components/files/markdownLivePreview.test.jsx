import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { CollabDocSync } from "./collabDocSync.js";
import { useFileEditor } from "./useFileEditor.js";

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: vi.fn().mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' }),
  },
}));

/** Minimal host using the shared editor mount, like PlainTextSurface. */
function Surface({ sync }) {
  const { attachHost } = useFileEditor({
    ytext: sync.ytext,
    awareness: sync.awareness,
    canWrite: true,
    markdown: true,
    livePreview: true,
    ariaLabel: "Contents",
  });
  return <div ref={attachHost} data-slot="markdown-editor-surface" />;
}

function makeSync() {
  return new CollabDocSync({ driveId: "d1", path: "a.md" });
}

function cmView() {
  const host = document.querySelector("[data-slot$='-editor-surface']");
  return /** @type {any} */ (host).__cmView;
}

describe("markdown live preview diagrams", () => {
  it("draws a mermaid fence away from the cursor and shows its source under it", async () => {
    const sync = makeSync();
    sync.ytext.insert(0, "```mermaid\nflowchart TD\n  A --> B\n```\n\ntail\n");
    render(<Surface sync={sync} />);

    const view = cmView();
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    await waitFor(() => {
      if (!document.querySelector(".cm-lp-mermaid")) throw new Error("diagram not rendered yet");
    });

    // Putting the cursor inside the fence reveals the raw Markdown again.
    view.dispatch({ selection: { anchor: 12 } });
    await waitFor(() => expect(document.querySelector(".cm-lp-mermaid")).toBeNull());
    expect(view.state.doc.toString()).toContain("flowchart TD");
  });

  it("leaves other fenced code as a code block", async () => {
    const sync = makeSync();
    sync.ytext.insert(0, "```js\nconst a = 1;\n```\n\ntail\n");
    render(<Surface sync={sync} />);

    const view = cmView();
    view.dispatch({ selection: { anchor: view.state.doc.length } });

    await waitFor(() => expect(document.querySelector(".cm-lp-mermaid")).toBeNull());
    expect(view.contentDOM.textContent).toContain("const a = 1;");
  });
});
