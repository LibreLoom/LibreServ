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
    // shows and its two M3 progress bands animate while it is up.
    expect(bar.style.display).toBe("block");
    expect(bar.querySelector(".m-progress-bar-1")).toBeTruthy();
    expect(bar.querySelector(".m-progress-bar-2")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(bar.style.display).toBe("block");

    // It stays up for the navigation window, then clears itself.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(bar.style.display).toBe("block");

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(bar.style.display).toBe("none");
  });
});
