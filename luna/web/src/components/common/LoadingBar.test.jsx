import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router-dom";
import LoadingBar from "@libreloom/ui/components/common/LoadingBar.jsx";

function NavProbe() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate("/files")}>
      Go
    </button>
  );
}

describe("LoadingBar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts hidden and shows on navigation", () => {
    const { container, getByRole } = render(
      <MemoryRouter initialEntries={["/"]}>
        <LoadingBar />
        <Routes>
          <Route path="/" element={<NavProbe />} />
          <Route path="/files" element={<div>Files</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const bar = /** @type {HTMLElement | null} */ (
      container.querySelector(".m-progress-bar-1")?.parentElement
    );
    expect(bar).toBeTruthy();
    expect(bar.style.display).toBe("none");

    act(() => {
      getByRole("button", { name: "Go" }).click();
    });

    // Callback ref re-fires on remount when location.key changes: the bar
    // shows and its two M3 progress bands animate while it is up. It starts
    // closed (sunk below the bottom edge, faded out) so the flip to open
    // transitions instead of snapping in.
    expect(bar.style.display).toBe("block");
    expect(bar.classList.contains("m-loading-bar")).toBe(true);
    expect(bar.dataset.state).toBe("closed");
    expect(bar.querySelector(".m-progress-bar-1")).toBeTruthy();
    expect(bar.querySelector(".m-progress-bar-2")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(bar.style.display).toBe("block");
    expect(bar.dataset.state).toBe("open");

    // It stays up for the navigation window, then sinks back out (closed
    // again, still displayed while the exit plays) and clears itself.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bar.style.display).toBe("block");
    expect(bar.dataset.state).toBe("closed");

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(bar.style.display).toBe("none");
  });
});
