import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import NotFoundPage from "./NotFoundPage";
import { OPEN_FILE_SEARCH_EVENT } from "../lib/fileSearch.js";

const auth = vi.hoisted(() => ({ value: { user: null, loading: false } }));

vi.mock("../context/AuthContext", () => ({ useAuth: () => auth.value }));
vi.mock("../components/ui/Navbar", () => ({
  default: () => <nav aria-label="Main navigation" />,
}));

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <NotFoundPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  auth.value = { user: null, loading: false };
});

describe("NotFoundPage", () => {
  it("shows the error code, tonight's moon, and the attempted path decoded", () => {
    renderAt("/definitely/not%20a/page?x=1");
    expect(screen.getByText("Error 404")).toBeTruthy();
    expect(screen.getByText("Tonight's moon")).toBeTruthy();
    expect(screen.getAllByText("/definitely/not a/page?x=1").length).toBeGreaterThan(0);
    expect(screen.getByText("Not found")).toBeTruthy();
  });

  it("suggests a close match for a mistyped route", () => {
    renderAt("/galery");
    expect(screen.getByRole("link", { name: "Photos" })).toHaveAttribute(
      "href",
      "/photos",
    );
  });

  it("understands other words for a page", () => {
    renderAt("/pictures");
    expect(screen.getByRole("link", { name: "Photos" })).toHaveAttribute(
      "href",
      "/photos",
    );
  });

  it("never suggests the same page twice", () => {
    renderAt("/files");
    expect(screen.getAllByRole("link", { name: "Files" })).toHaveLength(1);
  });

  it("hides admin pages from members", () => {
    auth.value = { user: { role: "member" }, loading: false };
    renderAt("/users");
    expect(screen.queryByRole("link", { name: "Users" })).toBeNull();
  });

  it("offers sign-in when signed out, with no file search or navbar", () => {
    renderAt("/Documents/report.pdf");
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/login",
    );
    expect(screen.queryByRole("button", { name: "Search for a file" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Main navigation" })).toBeNull();
  });

  it("opens universal search with the guessed file name", () => {
    auth.value = { user: { role: "admin" }, loading: false };
    const listener = vi.fn();
    window.addEventListener(OPEN_FILE_SEARCH_EVENT, listener);
    try {
      renderAt("/documents/Tax%202024.pdf");

      expect(screen.queryByText("Find a file")).toBeNull();
      expect(screen.getByRole("link", { name: "Files" })).toHaveAttribute("href", "/files");
      expect(screen.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
      expect(screen.getByRole("navigation", { name: "Main navigation" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Search for a file" }));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].detail).toEqual({ initialQuery: "Tax 2024.pdf" });
    } finally {
      window.removeEventListener(OPEN_FILE_SEARCH_EVENT, listener);
    }
  });

  it("hides Go back when this is the first page in the tab", () => {
    renderAt("/xyz");
    expect(screen.queryByRole("button", { name: "Go back" })).toBeNull();
  });
});

describe("NotFoundPage long paths", () => {
  it("shortens the pill but keeps the full path for screen readers", () => {
    renderAt("/some/really/long/old-link-name-here");
    expect(screen.getByText("…/old-link-name-here")).toBeTruthy();
    expect(screen.getByText("/some/really/long/old-link-name-here")).toHaveClass("sr-only");
    // "some" is one letter off "home", but Home already lives in Where to next.
    expect(screen.queryByRole("navigation", { name: "Did you mean" })).toBeNull();
  });
});
