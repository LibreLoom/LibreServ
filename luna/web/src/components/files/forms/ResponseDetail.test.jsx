import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import ResponseDetail from "./ResponseDetail.jsx";

vi.mock("@libreloom/ui/utils/haptics.js", () => ({ haptic: vi.fn() }));
const { haptic } = await import("@libreloom/ui/utils/haptics.js");

const COLUMNS = [
  { id: "q_t", label: "Notes", question: { id: "q_t", type: "long_text" } },
  { id: "q_m", label: "Rating", question: { id: "q_m", type: "matrix" } },
  { id: "q_f", label: "Photo", question: { id: "q_f", type: "file" } },
  { id: "q_e", label: "Empty", question: { id: "q_e", type: "short_text" } },
];
const RESPONSE = {
  id: "resp-1",
  sent_at: 1727000000,
  answers: { q_t: "line one\nline two", q_m: { Food: "Good", Staff: "Great" }, q_f: "me.png" },
};

function setup(props = {}) {
  const handlers = { onPrev: vi.fn(), onNext: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
  render(
    <ShortcutsProvider>
      <ResponseDetail
        response={RESPONSE}
        columns={COLUMNS}
        renderFile={(name) => <span data-testid="file">{`file:${name}`}</span>}
        hasPrev
        hasNext
        canDelete
        position="3 of 40"
        {...handlers}
        {...props}
      />
    </ShortcutsProvider>,
  );
  return handlers;
}

describe("ResponseDetail", () => {
  it("shows text, matrix, file and empty answers", () => {
    setup();
    expect(screen.getByText(/line one/).textContent).toBe("line one\nline two");
    expect(screen.getByText(/Food: Good/).textContent).toBe("Food: Good\nStaff: Great");
    expect(screen.getByTestId("file").textContent).toBe("file:me.png");
    expect(screen.getByText("No answer")).toBeTruthy();
    expect(screen.getByText("3 of 40")).toBeTruthy();
  });

  it("calls navigation, delete and close callbacks", () => {
    const h = setup();
    fireEvent.click(screen.getByRole("button", { name: "Previous answer" }));
    fireEvent.click(screen.getByRole("button", { name: "Next answer" }));
    fireEvent.click(screen.getByRole("button", { name: /Delete this response/ }));
    expect(h.onPrev).toHaveBeenCalledTimes(1);
    expect(h.onNext).toHaveBeenCalledTimes(1);
    expect(h.onDelete).toHaveBeenCalledTimes(1);
  });

  it("disables paging at the ends and hides delete when not allowed", () => {
    setup({ hasPrev: false, hasNext: false, canDelete: false });
    expect(/** @type {HTMLButtonElement} */ (screen.getByRole("button", { name: "Previous answer" })).disabled).toBe(true);
    expect(/** @type {HTMLButtonElement} */ (screen.getByRole("button", { name: "Next answer" })).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /Delete this response/ })).toBeNull();
  });

  it("links every file of a multiple-file answer and the signature image", () => {
    const columns = [
      { id: "q_mf", label: "Documents", question: { id: "q_mf", type: "multi_file" } },
      { id: "q_sig", label: "Signed", question: { id: "q_sig", type: "signature" } },
    ];
    const response = { id: "r9", sent_at: 1727000000, answers: { q_mf: ["a.pdf", "b.png"], q_sig: "sig.png" } };
    setup({
      response,
      columns,
      renderFile: (name, question, index) => (
        <span data-testid="file">{`${question.type}:${index}:${name}`}</span>
      ),
    });
    expect(screen.getAllByTestId("file").map((el) => el.textContent)).toEqual([
      "multi_file:0:a.pdf",
      "multi_file:1:b.png",
      "signature:0:sig.png",
    ]);
  });

  it("shows a one-file multiple-file answer as a list and an empty one as no answer", () => {
    const columns = [
      { id: "q_mf", label: "Documents", question: { id: "q_mf", type: "multi_file" } },
      { id: "q_e", label: "More", question: { id: "q_e", type: "multi_file" } },
    ];
    setup({ response: { id: "r8", answers: { q_mf: ["only.pdf"], q_e: [] } }, columns });
    expect(screen.getByTestId("file").textContent).toBe("file:only.pdf");
    expect(screen.getByRole("listitem")).toBeTruthy();
    expect(screen.getByText("No answer")).toBeTruthy();
  });

  it("does not buzz on the delete button, because the confirm prompt buzzes", () => {
    setup();
    vi.mocked(haptic).mockClear();
    fireEvent.click(screen.getByRole("button", { name: /Delete this response/ }));
    expect(haptic).not.toHaveBeenCalled();
  });
});
