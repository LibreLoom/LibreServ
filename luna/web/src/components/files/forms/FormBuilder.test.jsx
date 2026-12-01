import { describe, expect, it, vi, afterEach } from "vitest";

const socketState = vi.hoisted(() => ({ instances: [] }));

// Drive editing opens the collab hub. This stand-in welcomes a single peer
// so the form seeds from the file without a real WebSocket.
vi.mock("../office/collabSocket.js", () => ({
  CollabSocket: class {
    constructor() {
      this.onMessage = null;
      this.onStatus = null;
      this._closed = false;
      this._attempts = 0;
      socketState.instances.push(this);
    }
    connect() {
      this.onStatus?.("open");
      this.onMessage?.({
        type: "welcome",
        peer_id: 1,
        peers: [{ peer_id: 1, username: "Max", color: "var(--accent)" }],
      });
    }
    close() { this._closed = true; }
    sendOp() {}
    sendPresence() {}
    sendSaved() {}
  },
}));
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import FormBuilder from "./FormBuilder.jsx";
import { driveSource, FileSourceProvider, shareSource } from "../../../lib/fileSource.jsx";
import {
  addFormVariable,
  patchFormQuestion,
  patchFormVariable,
  setFormSetting,
} from "../../../lib/formYDoc.js";

vi.mock("../../share/ShareSheet.jsx", () => ({
  default: ({ startWithNewLink }) => (
    <div role="dialog" aria-label={startWithNewLink ? "New link" : "Share"} />
  ),
}));

// Guest saves go through chunked upload — putBinaryProgress is XHR-based
// and unreachable in jsdom, so resolve it like a complete chunk would.
vi.mock("../../../lib/api.js", async (importOriginal) => ({
  ...(await importOriginal()),
  putBinaryProgress: vi.fn(async () => ({ received: 4 })),
}));

// Wrap the real Y.Doc writers so the logic test can see what the builder asks
// for; everything else still writes the actual document.
vi.mock("../../../lib/formYDoc.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../../../lib/formYDoc.js")} */ (await importOriginal());
  return {
    ...actual,
    patchFormQuestion: vi.fn(actual.patchFormQuestion),
    setFormSetting: vi.fn(actual.setFormSetting),
    addFormVariable: vi.fn(actual.addFormVariable),
    patchFormVariable: vi.fn(actual.patchFormVariable),
  };
});

const FORM_DOC = JSON.stringify({
  version: 1,
  title: "Family reunion RSVP",
  settings: { collecting: true, allowEdits: true },
  questions: [
    { v: 1, id: "q_1", type: "short_text", label: "Your name?", required: true, config: {} },
  ],
});

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function mountBuilder({ source = driveSource, canWrite = true } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const reg = { save: /** @type {null | (() => Promise<unknown>)} */ (null) };
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <Toaster />
        <FileSourceProvider source={source}>
          <FormBuilder
            driveId="d1"
            path="rsvp.lunaform"
            name="rsvp.lunaform"
            canWrite={canWrite}
            onRegisterSave={(f) => { reg.save = f; }}
            onSaveStateChange={() => {}}
          />
        </FileSourceProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return reg;
}

function stubFetch(handler) {
  const calls = /** @type {[string, string][]} */ ([]);
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    const m = /** @type {string} */ (init.method || "GET").toUpperCase();
    calls.push([u, m]);
    return handler(u, m);
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  socketState.instances.length = 0;
});

describe("FormBuilder drive source", () => {
  it("loads through the member APIs and saves through the upload route", async () => {
    const calls = stubFetch((u, m) => {
      if (u.includes("/files/content")) return new Response(FORM_DOC, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) {
        return json({
          total: 1,
          questions: [{ id: "q_1", answered: 1, values: [] }],
        });
      }
      if (u.includes("/api/v1/forms/responses")) {
        return json({ responses: [{ id: "r1", answers: { q_1: "Ann" } }], total: 1, next_offset: null });
      }
      if (u.includes("/files/upload") && m === "POST") return json({ name: "rsvp.lunaform" });
      return json({}, 404);
    });
    const reg = mountBuilder();

    const title = await screen.findByLabelText("Form title");
    expect(title).toHaveValue("Family reunion RSVP");
    // The Questions tab never pulls the answers file.
    expect(calls.some(([u]) => u.includes("/api/v1/forms/responses"))).toBe(false);
    // Members still get the share affordance.
    expect(screen.getByRole("button", { name: "Share this form" })).toBeInTheDocument();

    fireEvent.change(title, { target: { value: "Party RSVP" } });
    await waitFor(() => expect(reg.save).toBeTruthy());
    await act(async () => {
      await reg.save?.();
    });
    expect(
      calls.some(([u, m]) => u.includes("/api/v1/drives/d1/files/upload") && m === "POST"),
    ).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /Responses/ }));
    expect((await screen.findAllByText("Ann")).length).toBeGreaterThan(0);
    // Only the first page is requested.
    expect(
      calls.some(([u]) => u.includes("/api/v1/forms/responses?drive_id=d1&path=rsvp.lunaform&offset=0&limit=100")),
    ).toBe(true);
  });

  it("view-only members see questions and answers but never a save", async () => {
    const calls = stubFetch((u) => {
      if (u.includes("/files/content")) return new Response(FORM_DOC, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) {
        return json({ total: 1, questions: [{ id: "q_1", answered: 1, values: [] }] });
      }
      if (u.includes("/api/v1/forms/responses")) {
        return json({ responses: [{ id: "r1", answers: { q_1: "Ann" } }], total: 1, next_offset: null });
      }
      return json({}, 404);
    });
    const reg = mountBuilder({ canWrite: false });

    const title = await screen.findByLabelText("Form title");
    expect(title).toBeDisabled();
    // The save thunk is never registered for a viewer.
    await act(async () => {});
    expect(reg.save).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: /Responses/ }));
    expect((await screen.findAllByText("Ann")).length).toBeGreaterThan(0);
    expect(calls.some(([u]) => u.includes("/files/upload"))).toBe(false);
  });
});

describe("FormBuilder attachments", () => {
  const FILE_DOC = JSON.stringify({
    version: 1,
    title: "Receipts",
    settings: { collecting: true },
    questions: [{ v: 1, id: "q_f", type: "file", label: "Receipt", config: {} }],
  });

  it("links attachments through the form's own file route, never the drive files API", async () => {
    stubFetch((u) => {
      if (u.includes("/files/content")) return new Response(FILE_DOC, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) {
        return json({ total: 1, questions: [{ id: "q_f", answered: 1, values: [] }] });
      }
      if (u.includes("/api/v1/forms/responses")) {
        return json({
          responses: [{ id: "r1", answers: { q_f: "0123456789abcdef.pdf" } }],
          total: 1,
          next_offset: null,
        });
      }
      return json({}, 404);
    });
    mountBuilder();
    fireEvent.click(await screen.findByRole("radio", { name: /Responses/ }));
    // The summary stays a count; the attachment opens from its response.
    fireEvent.click(await screen.findByText("0123456789abcdef.pdf"));
    const link = await screen.findByRole("link", { name: "Open the attached file" });
    expect(link.getAttribute("href")).toBe(
      "/api/v1/forms/file?drive_id=d1&path=rsvp.lunaform&name=0123456789abcdef.pdf",
    );
  });

  it("builds the guest route from the link, with no path for a file link", () => {
    const source = shareSource({ token: "tok", kind: "file", fileName: "rsvp.lunaform", caps: "full" });
    expect(source.formFileHref("d1", "", "0123456789abcdef.pdf")).toBe(
      "/s/tok/form-file?name=0123456789abcdef.pdf",
    );
  });
});

describe("FormBuilder guest source", () => {
  const guest = (caps) =>
    /** @type {import("../../../lib/fileSource.jsx").FileSource} */ (
      shareSource({ token: "tok", kind: "file", fileName: "rsvp.lunaform", caps })
    );

  function guestFetch() {
    return stubFetch((u, m) => {
      if (u === "/s/tok/file") return new Response(FORM_DOC, { status: 200 });
      if (u.startsWith("/s/tok/summary")) {
        return json({ total: 1, questions: [{ id: "q_1", answered: 1, values: [] }] });
      }
      if (u.startsWith("/s/tok/responses")) {
        return json({ responses: [{ id: "r1", answers: { q_1: "Bob" } }], total: 1, next_offset: null });
      }
      if (u === "/s/tok/upload" && m === "POST") return json({ upload_id: "u9" });
      if (u.includes("/s/tok/upload/u9/complete")) return json({ ok: true });
      return json({}, 404);
    });
  }

  it("a full link guest edits the same fields and saves through /s/", async () => {
    const calls = guestFetch();
    const reg = mountBuilder({ source: guest("full"), canWrite: true });

    const title = await screen.findByLabelText("Form title");
    expect(title).toHaveValue("Family reunion RSVP");
    // Guests do not pull answers until the Responses tab opens.
    expect(calls.some(([u]) => u.startsWith("/s/tok/responses"))).toBe(false);
    // Guests can fill the form in but cannot manage sharing.
    expect(screen.queryByRole("button", { name: "Share this form" })).not.toBeInTheDocument();

    fireEvent.change(title, { target: { value: "Party" } });
    await waitFor(() => expect(reg.save).toBeTruthy());
    await act(async () => {
      await reg.save?.();
    });
    expect(calls.some(([u, m]) => u === "/s/tok/upload" && m === "POST")).toBe(true);
    expect(calls.some(([u]) => u.includes("/api/v1/"))).toBe(false);

    // A full link can read the answers through the link-scoped route.
    fireEvent.click(screen.getByRole("radio", { name: /Responses/ }));
    expect((await screen.findAllByText("Bob")).length).toBeGreaterThan(0);
    expect(calls.some(([u]) => u.startsWith("/s/tok/responses"))).toBe(true);
  });

  it("a view link guest reads everything but cannot save", async () => {
    const calls = guestFetch();
    const reg = mountBuilder({ source: guest("view"), canWrite: false });

    const title = await screen.findByLabelText("Form title");
    expect(title).toBeDisabled();
    await act(async () => {});
    expect(reg.save).toBeNull();
    expect(calls.some(([u]) => u.includes("/s/tok/upload"))).toBe(false);

    // A view link has no manager Responses route, so the tab is not offered.
    expect(screen.queryByRole("radio", { name: /Responses/ })).toBeNull();
  });
});

describe("FormBuilder responses paging", () => {
  const MANY = JSON.stringify({
    version: 1,
    title: "Potluck",
    settings: {},
    questions: [
      { v: 1, id: "q_c", type: "choice", label: "Coming?", config: { options: ["Yes", "No"] } },
      { v: 1, id: "q_t", type: "short_text", label: "Name", config: {} },
    ],
  });

  function stubPages() {
    return stubFetch((u) => {
      if (u.includes("/files/content")) return new Response(MANY, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) {
        return json({
          total: 250,
          questions: [
            {
              id: "q_c",
              answered: 250,
              values: [{ value: "Yes", count: 200 }, { value: "No", count: 50 }],
            },
            { id: "q_t", answered: 240, values: [] },
          ],
        });
      }
      if (u.includes("/api/v1/forms/responses")) {
        const offset = Number(new URL(u, "http://luna").searchParams.get("offset")) || 0;
        if (offset === 0) {
          return json({
            responses: [{ id: "r1", answers: { q_c: "Yes", q_t: "first" } }],
            total: 250,
            next_offset: 100,
          });
        }
        return json({
          responses: [{ id: "r101", answers: { q_c: "No", q_t: "second" } }],
          total: 250,
          next_offset: 200,
        });
      }
      return json({}, 404);
    });
  }

  it("shows one page and the summary for the whole answers file", async () => {
    const calls = stubPages();
    mountBuilder();
    await screen.findByLabelText("Form title");
    fireEvent.click(screen.getByRole("radio", { name: /Responses/ }));

    expect(await screen.findByText("first")).toBeInTheDocument();
    expect(screen.getByText("Showing 1–1 of 250")).toBeInTheDocument();
    // Summary answers cover every page, not just the row on screen.
    expect(screen.getAllByText("250 answered").length).toBeGreaterThan(0);
    expect(screen.getByText("200 · 80%")).toBeInTheDocument();
    expect(screen.getByText(/Answers are in the table below/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /Next page/ })[0]);
    expect(await screen.findByText("second")).toBeInTheDocument();
    expect(screen.getByText("Showing 101–101 of 250")).toBeInTheDocument();
    expect(
      calls.some(([u]) => u.includes("offset=100&limit=100")),
    ).toBe(true);
  });

  it("refreshes the page and summary only while Responses is open", async () => {
    const calls = stubPages();
    mountBuilder();
    await screen.findByLabelText("Form title");
    const socket = socketState.instances[socketState.instances.length - 1];
    expect(socket).toBeTruthy();

    // Questions tab: the event is ignored.
    await act(async () => {
      socket.onMessage({ type: "form_response", count: 1 });
    });
    expect(calls.some(([u]) => u.includes("/api/v1/forms/responses"))).toBe(false);

    fireEvent.click(screen.getByRole("radio", { name: /Responses/ }));
    await screen.findByText("first");
    await screen.findByText("250 answered");
    const before = calls.filter(([u]) => u.includes("/api/v1/forms/responses")).length;
    const summaries = calls.filter(([u]) => u.includes("/api/v1/forms/summary")).length;

    await act(async () => {
      socket.onMessage({ type: "form_response", count: 2 });
    });
    await waitFor(() =>
      expect(
        calls.filter(([u]) => u.includes("/api/v1/forms/responses")).length,
      ).toBe(before + 1),
    );
    expect(calls.filter(([u]) => u.includes("/api/v1/forms/summary")).length).toBe(summaries + 1);
  });
});

describe("FormBuilder editing", () => {
  const TWO = JSON.stringify({
    version: 1,
    title: "Potluck",
    settings: {},
    questions: [
      { v: 1, id: "q_a", type: "choice", label: "Dish?", config: { options: ["Salad", "Soup"] } },
      { v: 1, id: "q_b", type: "long_text", label: "Anything else?", config: {} },
    ],
  });

  function stubForm() {
    return stubFetch((u) => {
      if (u.includes("/files/content")) return new Response(TWO, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
  }

  it("edits a picture's description in place and clears it with the picture", async () => {
    const withPicture = JSON.stringify({
      version: 1,
      title: "Potluck",
      settings: {},
      questions: [
        { v: 1, id: "q_a", type: "short_text", label: "Dish?", image: "ab12.png", imageAlt: "A salad bowl", config: {} },
        { v: 1, id: "q_b", type: "short_text", label: "Drink?", config: {} },
      ],
    });
    stubFetch((u) => {
      if (u.includes("/files/content") && !u.includes("ab12")) {
        return new Response(withPicture, { status: 200 });
      }
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [] });
      return json({}, 404);
    });
    mountBuilder();
    const alt = await screen.findByLabelText("Picture description for question 1");
    expect(alt).toHaveValue("A salad bowl");
    // Only questions with a picture get the field.
    expect(screen.queryByLabelText("Picture description for question 2")).toBeNull();
    fireEvent.change(alt, { target: { value: "A big salad" } });
    expect(await screen.findByDisplayValue("A big salad")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove picture" }));
    await waitFor(() =>
      expect(screen.queryByLabelText("Picture description for question 1")).toBeNull(),
    );
  });

  it("moves a question down and keeps everything on it", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("button", { name: "Move this question down" })[0]);
    await waitFor(() => {
      const labels = screen.getAllByLabelText(/^Question \d$/).map((el) => /** @type {HTMLInputElement} */ (el).value);
      expect(labels).toEqual(["Anything else?", "Dish?"]);
    });
    expect(screen.getByDisplayValue("Salad")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Soup")).toBeInTheDocument();
  });

  it("writes the submit button text from the form behavior card", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.change(screen.getByRole("textbox", { name: "Submit button text" }), {
      target: { value: "Send it" },
    });
    await waitFor(() =>
      expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "submitText", "Send it"),
    );
  });

  it("adds a question from the shared menu, and has no notify setting", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    expect(screen.queryByText(/Tell me when someone answers/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Email/ }));
    await waitFor(() => expect(screen.getAllByLabelText(/^Question \d$/)).toHaveLength(3));
  });

  it("adds a section and a heading from the menu and renders their cards", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");

    // The menu groups the types: Questions first, then Layout, where sections live.
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    const menu = await screen.findByRole("menu", { name: "Add a question" });
    expect(within(menu).getByText("Text")).toBeInTheDocument();
    expect(within(menu).getByText("Layout")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Section/ }));
    const page = await screen.findByRole("region", { name: "Page 1" });
    expect(within(page).getByLabelText("Section title")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Heading/ }));
    const heading = await screen.findByLabelText("Heading");
    expect(heading.closest("[data-layout-block]")).toHaveAttribute("data-layout-block", "heading");

    // Layout blocks and sections take no number: the two questions still read 1 of 2 and 2 of 2.
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    expect(screen.queryByText("3 of 3")).toBeNull();
    expect(screen.getAllByLabelText(/^Question \d$/)).toHaveLength(2);
  });

  it("adds a grid and edits its rows and columns, and adds a scale with its range options", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");

    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Grid/ }));
    expect(await screen.findByLabelText("Row 1")).toHaveValue("Row 1");
    expect(screen.getByLabelText("Column 2")).toHaveValue("Column 2");
    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    expect(await screen.findByLabelText("Row 2")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Row 2"), { target: { value: "Food" } });
    await waitFor(() => expect(screen.getByLabelText("Row 2")).toHaveValue("Food"));

    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Scale/ }));
    expect(await screen.findByLabelText("Highest number")).toHaveValue(5);
  });

  it("names a new section as a page and removes it from its own card", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Section/ }));
    await screen.findByRole("region", { name: "Page 1" });
    // The section's own card owns removal, so the header offers no second button.
    expect(screen.getAllByRole("button", { name: "Remove this question" })).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Remove section" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Page 1" })).toBeNull());
  });

  it("Collect responses goes straight to the New link form", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getByRole("button", { name: /Collect responses/i }));
    expect(await screen.findByRole("dialog", { name: "New link" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Share" })).toBeNull();
  });

  it("removes a question and brings it back with Undo", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("button", { name: "Remove this question" })[1]);
    await waitFor(() => expect(screen.queryByDisplayValue("Anything else?")).toBeNull());
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByDisplayValue("Anything else?")).toBeInTheDocument();
  });

  it("keeps options when a choice question becomes checkboxes", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("button", { name: "Question type" })[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Checkboxes/ }));
    await waitFor(() => expect(screen.getByDisplayValue("Salad")).toBeInTheDocument());
    expect(screen.getByDisplayValue("Soup")).toBeInTheDocument();
  });

  it("adding a rule writes the new logic shape to the question and shows Has logic", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Anything else?");
    // The first question has nothing above it, so only the second offers a rule.
    fireEvent.click(screen.getByRole("button", { name: "Add logic" }));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_b", {
        logic: {
          conditions: { type: "group", operator: "and", items: [] },
          actions: ["show"],
        },
      }),
    );
    expect(await screen.findByText("Has logic")).toBeInTheDocument();
  });

  it("offers the form's calculated values as a condition source", async () => {
    const withLogic = JSON.stringify({
      version: 1,
      title: "Potluck",
      settings: {},
      variables: [{ id: "v_total", name: "Total price", expression: "1" }],
      questions: [
        { v: 1, id: "q_a", type: "short_text", label: "Dish?", config: {} },
        {
          v: 1,
          id: "q_b",
          type: "short_text",
          label: "Drink?",
          config: {},
          logic: {
            conditions: {
              type: "group",
              operator: "and",
              items: [{ type: "condition", questionId: "q_a", op: "equals", value: "x" }],
            },
            actions: ["show"],
          },
        },
      ],
    });
    stubFetch((u) => {
      if (u.includes("/files/content")) return new Response(withLogic, { status: 200 });
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
    mountBuilder();
    await screen.findByDisplayValue("Drink?");
    fireEvent.click(await screen.findByRole("button", { name: /Question to check/ }));
    // The Calculated values card and the logic picker both carry the title now.
    expect((await screen.findAllByText("Calculated values")).length).toBeGreaterThan(0);
    expect(await screen.findByText("Total price")).toBeInTheDocument();
  });

  it("adds a calculated value, names it, and offers the helper line on text blocks", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");

    fireEvent.click(screen.getByRole("button", { name: "Add a calculated value" }));
    await waitFor(() =>
      expect(addFormVariable).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: expect.stringMatching(/^v_/), name: "", expression: "" }),
      ),
    );
    const name = await screen.findByLabelText("Value name");
    fireEvent.change(name, { target: { value: "Total" } });
    await waitFor(() =>
      expect(patchFormVariable).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringMatching(/^v_/),
        { name: "Total" },
      ),
    );
    expect(screen.getByDisplayValue("Total")).toBeInTheDocument();

    // A heading block says how to drop a calculated value into its text.
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Heading/ }));
    expect(await screen.findByText("Can show calculated values")).toBeInTheDocument();
  });

  it("sets a question's width and where a section goes next", async () => {
    stubFetch((u) => {
      if (u.includes("/files/content")) {
        return new Response(
          JSON.stringify({
            version: 1,
            title: "Potluck",
            settings: {},
            questions: [
              { v: 1, id: "q_a", type: "choice", label: "Dish?", config: { options: ["Salad", "Soup"] } },
              { v: 1, id: "s_2", type: "section", label: "Extras" },
              { v: 1, id: "q_b", type: "short_text", label: "Drink?", config: {} },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("radio", { name: "Half width" })[0]);
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_a", { width: "half" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "After this section" }));
    fireEvent.click(await screen.findByRole("option", { name: "Submit the form" }));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "s_2", { afterSection: "submit" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Where Soup goes/ }));
    fireEvent.click(await screen.findByRole("option", { name: "Extras" }));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_a", {
        config: { routes: { Soup: "s_2" } },
      }),
    );
  });

  it("sets the width of a layout block, offers width only on items that are not sections, and routes only real answers", async () => {
    stubFetch((u) => {
      if (u.includes("/files/content")) {
        return new Response(
          JSON.stringify({
            version: 1,
            title: "Potluck",
            settings: {},
            questions: [
              // A blank and a repeated option must not become routing rows.
              { v: 1, id: "q_a", type: "choice", label: "Dish?", config: { options: ["Salad", "", "Salad", "Soup"] } },
              { v: 1, id: "s_2", type: "section", label: "Extras" },
              { v: 1, id: "h_1", type: "heading", label: "Thanks for coming", config: {} },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
    mountBuilder();
    await screen.findByDisplayValue("Dish?");

    // Width sits on the choice and the layout block only: the section has none.
    const widthToggles = screen.getAllByRole("radio", { name: "Half width" });
    expect(widthToggles).toHaveLength(2);

    // The second toggle belongs to the heading block (cards are listed in order).
    fireEvent.click(widthToggles[1]);
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "h_1", { width: "half" }),
    );

    // One routing row per distinct, non-blank option.
    expect(screen.getAllByRole("button", { name: /^Where / })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Where Salad goes/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Where Soup goes/ })).toBeInTheDocument();
  });

  it("adds a rating and sets how many stars it shows", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Rating/ }));

    const stars = () => document.querySelectorAll('[data-preview="stars"] svg');
    await waitFor(() => expect(stars()).toHaveLength(5));
    fireEvent.change(await screen.findByLabelText("Number of stars"), { target: { value: "7" } });
    await waitFor(() => expect(stars()).toHaveLength(7));
  });

  it("the question type menu draws the same groups as Add a question", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("button", { name: "Question type" })[0]);
    const menu = await screen.findByRole("menu", { name: "Question type" });
    // Some titles also name a type ("Scale"), so look for at least one match each.
    for (const title of ["Text", "Choice", "Scale", "Date and time", "Files", "Other", "Layout"]) {
      expect(within(menu).getAllByText(title).length).toBeGreaterThan(0);
    }
  });

  it("a type change starts from the new type's own settings", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getAllByRole("button", { name: "Question type" })[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Rating/ }));
    await waitFor(() => expect(screen.queryByDisplayValue("Salad")).toBeNull());
    expect(screen.queryByDisplayValue("Soup")).toBeNull();
    expect(await screen.findByLabelText("Number of stars")).toHaveValue(5);
  });

  it("moving between text types keeps the placeholder", async () => {
    stubFetch((u) => {
      if (u.includes("/files/content")) {
        return new Response(
          JSON.stringify({
            version: 1,
            title: "Potluck",
            settings: {},
            questions: [
              { v: 1, id: "q_a", type: "short_text", label: "Nickname?", config: { placeholder: "Your nickname" } },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
    mountBuilder();
    await screen.findByDisplayValue("Nickname?");
    expect(await screen.findByLabelText("Placeholder")).toHaveValue("Your nickname");

    fireEvent.click(screen.getByRole("button", { name: "Question type" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Email/ }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Question type" })).toHaveTextContent("Email"),
    );
    expect(screen.getByLabelText("Placeholder")).toHaveValue("Your nickname");
  });

  it("generated types say Luna fills them in", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Unique ID/ }));
    expect(await screen.findByText("Luna fills this in. Respondents never see it.")).toBeInTheDocument();
  });

  it("shows the general options under an input question and writes them", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    // The options start folded away under each input question.
    const [more] = screen.getAllByRole("button", { name: /More options/ });
    fireEvent.click(more);
    fireEvent.click(screen.getAllByRole("switch", { name: "Hide the label" })[0]);
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_a", { hideLabel: true }),
    );
  });

  it("start with today's date is written under the question's config", async () => {
    stubForm();
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Date$/ }));
    // The new date question is the last card, so its options button is the last one.
    const moreButtons = screen.getAllByRole("button", { name: /More options/ });
    fireEvent.click(moreButtons[moreButtons.length - 1]);
    fireEvent.click(screen.getByRole("switch", { name: "Start with today's date" }));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
        config: { prefillToday: true },
      }),
    );
  });
});

describe("FormBuilder grid, file and preview options", () => {
  function stubDoc(questions) {
    stubFetch((u) => {
      if (u.includes("/files/content")) {
        return new Response(
          JSON.stringify({ version: 1, title: "Survey", settings: {}, questions }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
  }

  const GRID = {
    v: 1,
    id: "q_m",
    type: "matrix",
    label: "How was each meal?",
    config: {
      rows: ["Breakfast", "Lunch"],
      rowIds: ["r1", "r2"],
      columns: ["Good", "Bad"],
      columnIds: ["c1", "c2"],
    },
  };

  it("edits a grid's rows: renames, adds and removes one, and the preview follows", async () => {
    stubDoc([GRID]);
    mountBuilder();
    await screen.findByDisplayValue("How was each meal?");
    expect(screen.getByLabelText("Row 1")).toHaveValue("Breakfast");
    expect(screen.getByLabelText("Row 2")).toHaveValue("Lunch");

    // Rename the first row; the grid preview shows the new name.
    fireEvent.change(screen.getByLabelText("Row 1"), { target: { value: "Brunch" } });
    await waitFor(() => expect(screen.getByLabelText("Row 1")).toHaveValue("Brunch"));
    const grid = /** @type {HTMLElement} */ (document.querySelector('[data-preview="grid"]'));
    expect(grid).not.toBeNull();
    expect(within(grid).getByText("Brunch")).toBeInTheDocument();

    // Removing the second row leaves one, and a grid keeps at least one row.
    fireEvent.click(screen.getByRole("button", { name: "Remove row 2" }));
    await waitFor(() => expect(screen.queryByLabelText("Row 2")).toBeNull());
    expect(screen.getByRole("button", { name: "Remove row 1" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Add row" }));
    expect(await screen.findByLabelText("Row 2")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Row 2"), { target: { value: "Dinner" } });
    await waitFor(() => expect(within(grid).getByText("Dinner")).toBeInTheDocument());
  });

  it("removes a grid column and keeps two columns at least", async () => {
    stubDoc([GRID]);
    mountBuilder();
    await screen.findByDisplayValue("How was each meal?");
    // Two columns is the least a grid keeps, so the first step adds a third.
    expect(screen.getByRole("button", { name: "Remove column 2" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add column" }));
    expect(await screen.findByLabelText("Column 3")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Remove column 3" }));
    await waitFor(() => expect(screen.queryByLabelText("Column 3")).toBeNull());
    expect(screen.getByRole("button", { name: "Remove column 1" })).toBeDisabled();
  });

  it("sets a file's largest size and most files, and never sends a number past the limit", async () => {
    stubDoc([{ v: 1, id: "q_m", type: "multi_file", label: "Receipts", config: {} }]);
    mountBuilder();
    await screen.findByDisplayValue("Receipts");

    const size = await screen.findByRole("spinbutton", { name: "Largest file (MB)" });
    const count = await screen.findByRole("spinbutton", { name: "Most files" });
    fireEvent.change(size, { target: { value: "4" } });
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_m", { config: { maxFileMb: 4 } }),
    );
    // The file limit is 10 MB: the typed number stays visible but is not saved.
    fireEvent.change(size, { target: { value: "50" } });
    expect(size).toHaveValue(50);
    expect(patchFormQuestion).not.toHaveBeenCalledWith(expect.anything(), "q_m", { config: { maxFileMb: 50 } });

    fireEvent.change(count, { target: { value: "5" } });
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_m", { config: { maxFiles: 5 } }),
    );
    // Twenty files is the most people can add.
    fireEvent.change(count, { target: { value: "25" } });
    expect(patchFormQuestion).not.toHaveBeenCalledWith(expect.anything(), "q_m", { config: { maxFiles: 25 } });

    fireEvent.click(screen.getByRole("radio", { name: "Photos only" }));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(expect.anything(), "q_m", { config: { allowedFiles: "images" } }),
    );
  });

  it("a single file question has the size limit but no count", async () => {
    stubDoc([{ v: 1, id: "q_f", type: "file", label: "Receipt", config: {} }]);
    mountBuilder();
    await screen.findByDisplayValue("Receipt");
    expect(await screen.findByRole("spinbutton", { name: "Largest file (MB)" })).toBeInTheDocument();
    expect(screen.queryByRole("spinbutton", { name: "Most files" })).toBeNull();
  });

  it("previews a drop zone for files, a numbered list for a ranking, and a camera for a barcode", async () => {
    stubDoc([
      { v: 1, id: "q_m", type: "multi_file", label: "Receipts", config: {} },
      { v: 1, id: "q_r", type: "ranking", label: "Rank these", config: { options: ["Tea", "Coffee"], optionIds: ["o1", "o2"] } },
      { v: 1, id: "q_b", type: "barcode", label: "Ticket", config: {} },
    ]);
    mountBuilder();
    await screen.findByDisplayValue("Receipts");
    expect(screen.getByText(/Drop photos or PDFs here/)).toBeInTheDocument();

    await screen.findByDisplayValue("Tea");
    const places = document.querySelectorAll('[data-preview="rank"]');
    expect(places).toHaveLength(2);
    expect(places[0]).toHaveTextContent("1");
    expect(places[1]).toHaveTextContent("2");

    expect(document.querySelector(".lucide-camera")).not.toBeNull();
  });
});

describe("FormBuilder payments", () => {
  /** A form fetch stub that keeps the Stripe key in memory like lunad does. */
  function stubPayments(questions, { saved = false, saveFails = false } = {}) {
    const state = { saved };
    const calls = stubFetch((u, m) => {
      if (u.includes("/files/content")) {
        return new Response(
          JSON.stringify({ version: 1, title: "Shop", settings: {}, questions }),
          { status: 200 },
        );
      }
      if (u.includes("/api/v1/forms/payment-key")) {
        if (m === "PUT") {
          if (saveFails) return json({ error: "Stripe did not accept that key." }, 400);
          state.saved = true;
          return json({ saved: true, mode: "test" });
        }
        if (m === "DELETE") {
          state.saved = false;
          return json({ saved: false, mode: null });
        }
        return json({ saved: state.saved, mode: state.saved ? "test" : null });
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
    return { calls, state };
  }

  const NAME_Q = { v: 1, id: "q_n", type: "short_text", label: "Your name?", config: {} };
  const PAY_Q = { v: 1, id: "q_p", type: "payment", label: "Deposit", config: {} };

  it("saves a restricted Stripe key, announces it once and clears the field", async () => {
    const { calls, state } = stubPayments([NAME_Q]);
    mountBuilder();
    const field = await screen.findByLabelText("Stripe key");
    expect(screen.getByText("Not saved")).toBeInTheDocument();

    fireEvent.change(field, { target: { value: "rk_test_abc123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));

    expect(await screen.findByText("Saved, test mode")).toBeInTheDocument();
    expect(state.saved).toBe(true);
    expect(
      calls.some(([u, m]) => u.includes("/api/v1/forms/payment-key?drive_id=d1&path=rsvp.lunaform") && m === "PUT"),
    ).toBe(true);
    expect(await screen.findAllByText("Stripe key saved.")).toHaveLength(1);
    expect(screen.getByLabelText("Stripe key")).toHaveValue("");
  });

  it("shows a failed save inside the card and keeps the pasted key", async () => {
    stubPayments([NAME_Q], { saveFails: true });
    mountBuilder();
    const field = await screen.findByLabelText("Stripe key");
    fireEvent.change(field, { target: { value: "rk_live_abc123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText("Stripe did not accept that key.")).toBeInTheDocument();
    expect(screen.getByLabelText("Stripe key")).toHaveValue("rk_live_abc123");
    expect(screen.queryByText("Stripe key saved.")).toBeNull();
  });

  it("removes a saved key", async () => {
    const { state } = stubPayments([NAME_Q], { saved: true });
    mountBuilder();
    expect(await screen.findByText("Saved, test mode")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Not saved")).toBeInTheDocument();
    expect(state.saved).toBe(false);
    expect(await screen.findAllByText("Stripe key removed.")).toHaveLength(1);
  });

  it("readers see the key's state but no way to save or remove it", async () => {
    stubPayments([NAME_Q], { saved: true });
    mountBuilder({ canWrite: false });
    expect(await screen.findByText("Saved, test mode")).toBeInTheDocument();
    expect(screen.queryByLabelText("Stripe key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("offers Payment in the Add a question menu", async () => {
    stubPayments([NAME_Q]);
    mountBuilder();
    await screen.findByDisplayValue("Your name?");
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    await screen.findByRole("menu", { name: "Add a question" });
    expect(screen.getByRole("menuitem", { name: /Payment/ })).toBeInTheDocument();
  });

  it("warns on a second payment that arrived by co-editing", async () => {
    stubPayments([NAME_Q, PAY_Q, { ...PAY_Q, id: "q_p2", label: "Tip" }]);
    mountBuilder();
    await screen.findByDisplayValue("Tip");
    expect(screen.getAllByText("A form can only take one payment.")).toHaveLength(1);
  });
});

describe("FormBuilder wiring", () => {
  function stubDoc(doc) {
    stubFetch((u) => {
      if (u.includes("/files/content")) {
        return new Response(JSON.stringify({ version: 1, title: "Potluck", settings: {}, ...doc }), { status: 200 });
      }
      if (u.includes("/api/v1/forms/summary")) return json({ total: 0, questions: [] });
      if (u.includes("/api/v1/forms/responses")) return json({ responses: [], total: 0, next_offset: null });
      return json({}, 404);
    });
  }

  const TWO = {
    questions: [
      { v: 1, id: "q_a", type: "short_text", label: "Dish?", config: {} },
      { v: 1, id: "q_b", type: "short_text", label: "Drink?", config: {} },
    ],
  };

  it("writes the form behavior settings: redirect, another response, saving and the messages", async () => {
    stubDoc(TWO);
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    fireEvent.change(screen.getByLabelText("Go to a web address after sending"), {
      target: { value: "https://example.com/thanks" },
    });
    await waitFor(() =>
      expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "redirectUrl", "https://example.com/thanks"),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Allow another response" }));
    await waitFor(() => expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "allowRefill", true));
    fireEvent.click(screen.getByRole("switch", { name: "Save unfinished answers on this device" }));
    await waitFor(() => expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "autoSave", false));
    fireEvent.change(screen.getByLabelText("Closed message"), { target: { value: "Back soon" } });
    await waitFor(() => expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "closedMessage", "Back soon"));
    fireEvent.change(screen.getByLabelText("Full message"), { target: { value: "No more room" } });
    await waitFor(() => expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "fullMessage", "No more room"));
  });

  it("deletes nothing on its own: automatic deletion waits for a yes and ignores half-typed numbers", async () => {
    stubDoc(TWO);
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    const days = screen.getByLabelText("Delete answers after");
    fireEvent.change(days, { target: { value: "7" } });
    fireEvent.change(days, { target: { value: "73" } });
    expect(setFormSetting).not.toHaveBeenCalledWith(expect.anything(), "autoDeleteDays", expect.anything());
    fireEvent.blur(days);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(setFormSetting).toHaveBeenCalledWith(expect.anything(), "autoDeleteDays", 73));
    expect(setFormSetting).not.toHaveBeenCalledWith(expect.anything(), "autoDeleteDays", 7);
  });

  it("keeps a half-built rule when another block is added", async () => {
    stubDoc(TWO);
    mountBuilder();
    await screen.findByDisplayValue("Drink?");
    fireEvent.click(screen.getByRole("button", { name: "Add logic" }));
    expect(await screen.findByText("Has logic")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Add a question/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Heading/ }));
    await screen.findByText("Can show calculated values");
    expect(screen.getByText("Has logic")).toBeInTheDocument();
  });

  it("picks a calculated value as the thing a rule checks", async () => {
    stubDoc({
      variables: [{ id: "v_total", name: "Total price", expression: "1" }],
      questions: [
        TWO.questions[0],
        {
          ...TWO.questions[1],
          logic: {
            conditions: {
              type: "group",
              operator: "and",
              items: [{ type: "condition", questionId: "q_a", op: "is_not_empty" }],
            },
            actions: ["show"],
          },
        },
      ],
    });
    mountBuilder();
    await screen.findByDisplayValue("Drink?");
    fireEvent.click(await screen.findByRole("button", { name: /Question to check/ }));
    fireEvent.click(await screen.findByText("Total price"));
    await waitFor(() =>
      expect(patchFormQuestion).toHaveBeenCalledWith(
        expect.anything(),
        "q_b",
        expect.objectContaining({
          logic: expect.objectContaining({
            conditions: expect.objectContaining({
              items: [expect.objectContaining({ questionId: "v_total" })],
            }),
          }),
        }),
      ),
    );
  });

  it("shows the link id only on types a link can fill", async () => {
    stubDoc({
      settings: { prefillFromUrl: true },
      questions: [
        { v: 1, id: "q_a", type: "short_text", label: "Dish?", config: {} },
        { v: 1, id: "q_pw", type: "password", label: "Secret?", config: {} },
        { v: 1, id: "q_f", type: "file", label: "Receipt", config: {} },
        { v: 1, id: "q_sig", type: "signature", label: "Sign", config: {} },
      ],
    });
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    expect(screen.getAllByLabelText(/Link id for question/)).toHaveLength(1);
  });

  it("hides the link id on every card while filling from the link is off", async () => {
    stubDoc(TWO);
    mountBuilder();
    await screen.findByDisplayValue("Dish?");
    expect(screen.queryByLabelText(/Link id for question/)).toBeNull();
  });

  it("start with today's date reads back from the config after a click", async () => {
    stubDoc({ questions: [{ v: 1, id: "q_d", type: "date", label: "When?", config: {} }] });
    mountBuilder();
    await screen.findByDisplayValue("When?");
    fireEvent.click(screen.getByRole("button", { name: /More options/ }));
    const toggle = screen.getByRole("switch", { name: "Start with today's date" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Start with today's date" })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("offers the file options only on the file types, which lunad enforces", async () => {
    stubDoc({
      questions: [
        { v: 1, id: "q_f", type: "file", label: "Receipt", config: {} },
        { v: 1, id: "q_t", type: "short_text", label: "Name", config: {} },
      ],
    });
    mountBuilder();
    await screen.findByDisplayValue("Receipt");
    expect(screen.getAllByRole("spinbutton", { name: "Largest file (MB)" })).toHaveLength(1);
  });
});

