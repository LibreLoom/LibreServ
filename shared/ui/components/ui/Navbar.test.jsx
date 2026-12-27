import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Home } from "lucide-react";
import Navbar from "./Navbar.jsx";

afterEach(() => {
  delete document.documentElement.dataset.lunaEditor;
  window.localStorage.removeItem("lunaHamburgerPosition");
});

function renderNavbar() {
  return render(
    <MemoryRouter>
      <Navbar
        brand="Test"
        items={[{ to: "/", icon: Home, label: "Home", end: true }]}
        user={{ username: "admin", role: "admin" }}
        onLogout={() => {}}
        storageKey="lunaHamburgerPosition"
        editorKey="lunaEditor"
      />
    </MemoryRouter>
  );
}

async function setEditorOpen(open) {
  await act(async () => {
    if (open) {
      document.documentElement.dataset.lunaEditor = "office";
    } else {
      delete document.documentElement.dataset.lunaEditor;
    }
  });
}

describe("Navbar mobile FAB vs fullscreen editor", () => {
  // jsdom defaults to 1024px, which is the desktop breakpoint where the FAB is
  // hidden and dragging is off. These tests are a phone.
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
  });

  afterEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });
  });

  it("hides the menu button while the fullscreen editor is open", async () => {
    renderNavbar();
    const fab = await screen.findByLabelText("Toggle menu");
    expect(fab).toBeInTheDocument();

    await setEditorOpen(true);
    await waitFor(() =>
      expect(screen.queryByLabelText("Toggle menu")).not.toBeInTheDocument(),
    );

    await setEditorOpen(false);
    await waitFor(() =>
      expect(screen.queryByLabelText("Toggle menu")).toBeInTheDocument(),
    );
  });

  it("keeps the button when it is parked inside the headerbar strip", async () => {
    window.localStorage.setItem(
      "lunaHamburgerPosition",
      JSON.stringify({ x: 20, y: 20 }),
    );
    renderNavbar();

    await setEditorOpen(true);
    const fab = await screen.findByLabelText("Toggle menu");
    expect(fab).toBeInTheDocument();
  });

  it("hides the menu button while an ancestor is inert, even in the headerbar strip", async () => {
    window.localStorage.setItem(
      "lunaHamburgerPosition",
      JSON.stringify({ x: 20, y: 20 }),
    );
    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);

    try {
      render(
        <MemoryRouter>
          <Navbar
            brand="Test"
            items={[{ to: "/", icon: Home, label: "Home", end: true }]}
            user={{ username: "admin", role: "admin" }}
            onLogout={() => {}}
            storageKey="lunaHamburgerPosition"
            editorKey="lunaEditor"
          />
        </MemoryRouter>,
        { container: root },
      );

      expect(await screen.findByLabelText("Toggle menu")).toBeInTheDocument();

      await act(async () => {
        root.setAttribute("inert", "");
      });
      await waitFor(() =>
        expect(screen.queryByLabelText("Toggle menu")).not.toBeInTheDocument(),
      );

      await act(async () => {
        root.removeAttribute("inert");
      });
      await waitFor(() =>
        expect(screen.queryByLabelText("Toggle menu")).toBeInTheDocument(),
      );
    } finally {
      root.remove();
    }
  });

  it("clamps drags to the headerbar strip while the editor is open", async () => {
    window.localStorage.setItem(
      "lunaHamburgerPosition",
      JSON.stringify({ x: 20, y: 20 }),
    );
    renderNavbar();

    await setEditorOpen(true);
    const fab = await screen.findByLabelText("Toggle menu");

    fireEvent.pointerDown(fab, { pointerId: 1, button: 0, clientX: 40, clientY: 40 });
    await act(async () => {
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 400, clientY: 600 });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    expect(fab.style.top).toBe("48px");
  });

  it("anchors bottom-snapped corners with CSS bottom/left instead of inline pixel top/left", async () => {
    renderNavbar();
    const fab = await screen.findByLabelText("Toggle menu");
    fab.getBoundingClientRect = () =>
      /** @type {DOMRect} */ ({
        left: 310,
        top: 764,
        right: 370,
        bottom: 824,
        width: 60,
        height: 60,
        x: 310,
        y: 764,
        toJSON: () => ({}),
      });

    fireEvent.pointerDown(fab, { pointerId: 1, button: 0, clientX: 340, clientY: 794 });
    await act(async () => {
      fireEvent.pointerMove(document, { pointerId: 1, clientX: 50, clientY: 790 });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    await act(async () => {
      fireEvent.pointerUp(document, { pointerId: 1, clientX: 50, clientY: 790 });
    });

    expect(window.localStorage.getItem("lunaHamburgerPosition")).toBe("bottom-left");
    expect(fab.style.top).toBe("");
    expect(fab.style.left).toBe("");
    expect(fab.style.bottom).toBe("");
    expect(fab.style.right).toBe("");
    expect(fab.className).toContain("bottom-[max(1.25rem,env(safe-area-inset-bottom,0px))]");
    expect(fab.className).toContain("left-[max(1.25rem,env(safe-area-inset-left,0px))]");

    // Mobile browser address bars resize window.innerHeight on scroll; keep
    // the saved corner instead of wiping storage or shifting off the edge.
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 740 });
    await act(async () => {
      fireEvent(window, new Event("resize"));
    });
    expect(window.localStorage.getItem("lunaHamburgerPosition")).toBe("bottom-left");
    expect(fab.className).toContain("bottom-[max(1.25rem,env(safe-area-inset-bottom,0px))]");
    expect(fab.className).toContain("left-[max(1.25rem,env(safe-area-inset-left,0px))]");
  });

  it("keeps edge anchoring intact on a plain tap without dragging", async () => {
    renderNavbar();
    const fab = await screen.findByLabelText("Toggle menu");
    fab.getBoundingClientRect = () =>
      /** @type {DOMRect} */ ({
        left: 310,
        top: 764,
        right: 370,
        bottom: 824,
        width: 60,
        height: 60,
        x: 310,
        y: 764,
        toJSON: () => ({}),
      });

    fireEvent.pointerDown(fab, { pointerId: 1, button: 0, clientX: 340, clientY: 794 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 340, clientY: 794 });
    fireEvent.click(fab);

    expect(fab.style.top).toBe("");
    expect(fab.style.left).toBe("");
    expect(await screen.findByLabelText("Close navigation menu")).toBeInTheDocument();
  });

  it("migrates legacy pixel coordinates in localStorage into corner anchoring", async () => {
    window.localStorage.setItem(
      "lunaHamburgerPosition",
      JSON.stringify({ x: 20, y: 760 }),
    );
    renderNavbar();

    const fab = await screen.findByLabelText("Toggle menu");
    expect(fab.style.top).toBe("");
    expect(fab.style.left).toBe("");
    expect(fab.className).toContain("bottom-[max(1.25rem,env(safe-area-inset-bottom,0px))]");
    expect(fab.className).toContain("left-[max(1.25rem,env(safe-area-inset-left,0px))]");
  });

  it("keeps the scrim's dim through the closing commit", async () => {
    renderNavbar();
    fireEvent.click(await screen.findByLabelText("Toggle menu"));

    const scrim = await screen.findByLabelText("Close navigation menu");
    expect(scrim).toHaveAttribute("data-state", "open");
    expect(scrim.className).toContain("opacity-100");

    fireEvent.click(scrim);
    // The scrim's opacity follows the presence state, never the closed intent:
    // while the exit has not started the class stays opaque, and once it has,
    // the recipe's `both` fill owns the fade from 1 to 0 (the class holds the
    // closed steady state) so the page never flashes back into view.
    await waitFor(() => expect(scrim).toHaveAttribute("data-state", "closed"));
    expect(scrim.className).toContain("opacity-0");
    expect(scrim.className).toContain("pointer-events-none");
  });
});

describe("Navbar user menu keyboard", () => {
  function openFromKeyboard() {
    renderNavbar();
    const trigger = screen.getAllByRole("button", { name: "User menu" }).at(-1);
    return trigger;
  }

  it("keeps closed menu items out of reach", () => {
    renderNavbar();
    // The menu mounts only once it opens, and stays inert while it exits, so
    // a closed menu contributes nothing to the tab order or the tree.
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("opens from ArrowDown, lands on the first item and moves with the arrows", async () => {
    const trigger = openFromKeyboard();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toHaveAttribute("inert"));
    const items = screen.getAllByRole("menuitem");
    await waitFor(() => expect(items[0]).toHaveFocus());
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items.at(-1)).toHaveFocus();
    fireEvent.keyDown(items.at(-1), { key: "ArrowDown" });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(items.at(-1)).toHaveFocus();
  });

  it("returns focus to the trigger on Escape", async () => {
    const trigger = openFromKeyboard();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = (await screen.findAllByRole("menuitem"))[0];
    await waitFor(() => expect(item).toHaveFocus());
    fireEvent.keyDown(item, { key: "Escape" });
    expect(trigger).toHaveFocus();
    await waitFor(() => expect(document.querySelector('[role="menu"]')).toHaveAttribute("inert"));
  });
});

describe("Navbar press", () => {
  it("presses a nav pill and a menu row in place", () => {
    renderNavbar();
    const link = screen.getByRole("link", { name: "Home" });
    // The shared press recipes: a pill shrinks, a full-width row barely moves.
    expect(link.className).toMatch(/\bm-press\b/);
    expect(link.className).toMatch(/\bm-state\b/);
  });

  it("gives user menu triggers and items a pointer cursor and hover feedback", async () => {
    render(
      <MemoryRouter>
        <Navbar
          brand="Test"
          items={[{ to: "/", icon: Home, label: "Home", end: true }]}
          menuItems={[{ to: "/settings#security", icon: Home, label: "You" }]}
          user={{ username: "admin", role: "admin" }}
          onLogout={() => {}}
          storageKey="lunaHamburgerPosition"
          editorKey="lunaEditor"
        />
      </MemoryRouter>
    );

    const triggers = screen.getAllByRole("button", { name: "User menu" });
    for (const trigger of triggers) {
      expect(trigger.className).toContain("cursor-pointer");
    }

    fireEvent.click(triggers.at(-1));
    const items = await screen.findAllByRole("menuitem");
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.className).toContain("cursor-pointer");
      expect(item.className).toContain("hover:bg-primary");
      expect(item.className).toContain("hover:text-secondary");
      expect(item.className).toContain("focus-visible:bg-primary");
      expect(item.className).toContain("focus-visible:text-secondary");
    }
  });
});
