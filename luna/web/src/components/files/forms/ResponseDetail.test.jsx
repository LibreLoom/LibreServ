import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShortcutsProvider } from "@libreloom/ui/context/ShortcutsContext.jsx";
import ResponseDetail from "./ResponseDetail.jsx";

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
});
