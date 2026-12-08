import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import FormResponder from "./FormResponder.jsx";
import { draftKey, formFingerprint, loadDraft, saveDraft } from "../../../lib/formDraft.js";

/** @type {{ version: number, title: string, description: string, settings: Record<string, unknown>, questions: Record<string, unknown>[] }} */
const FORM = {
  version: 1,
  title: "Reunion RSVP",
  description: "",
  settings: { collecting: true, allowEdits: true, responseLimit: "unlimited" },
  questions: [
    {
      id: "q_1",
      type: "choice",
      label: "Coming?",
      required: true,
      config: { options: ["Yes", "No"] },
    },
    { id: "q_2", type: "short_text", label: "Your name" },
  ],
};

const STORE_KEY = "lunaform_responses_tok";

function seedResponses(entries) {
  localStorage.setItem(STORE_KEY, JSON.stringify(entries));
}

function storedResponses() {
  return JSON.parse(localStorage.getItem(STORE_KEY) || "[]");
}

function renderResponder(form = FORM, entry = "/s/tok", props = {}) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <FormResponder token="tok" form={form} {...props} />
    </MemoryRouter>,
  );
}

function okJson(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function lastPost(fetchMock) {
  const call = fetchMock.mock.calls.find(([, o]) => o && o.method === "POST");
  return call ? JSON.parse(call[1].body) : null;
}

async function answerFlowAndSend() {
  fireEvent.click(await screen.findByRole("radio", { name: "Yes" }));
  fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
  await screen.findByText(/Response submitted/i);
}

beforeEach(() => {
  localStorage.clear();
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0].trim();
    if (name) document.cookie = `${name}=;max-age=0;path=/`;
  }
});

describe("FormResponder", () => {
  it("sends the frozen form version with a submission", async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, id: "r_1" }));
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(FORM, "/s/tok", { version: "frozen-1" });

    await answerFlowAndSend();
    expect(lastPost(fetchMock).form_version).toBe("frozen-1");
  });

  it("sends a share password as UTF-8 base64", async () => {
    const fetchMock = vi.fn(async () => okJson({ ok: true, id: "r_1" }));
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(FORM, "/s/tok", { sharePassword: "tea ☕" });

    await answerFlowAndSend();
    const options = /** @type {any} */ (fetchMock.mock.calls.at(-1))?.[1] ?? {};
    const expected = btoa(
      String.fromCharCode(...new TextEncoder().encode("tea ☕")),
    );
    expect(options.headers["X-Share-Password-Utf8"]).toBe(expected);
    expect(options.headers["X-Share-Password"]).toBeUndefined();
  });

  it("edit links open every question on one page and save through the respond endpoint", async () => {
    const fetchMock = vi.fn(async (_url, options = {}) => {
      if (options.method === "POST") {
        return okJson({ ok: true, id: "r_1", edit_token: "tok-edit" });
      }
      return okJson({ ok: true, id: "r_1", answers: { q_1: "Yes", q_2: "Sam" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(FORM, "/s/tok?edit=tok-edit");

    // All questions are on one scrollable page — no stepping.
    expect(
      await screen.findByText(/Changing your answers/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Coming?")).toBeInTheDocument();
    expect(screen.getByText("Your name")).toBeInTheDocument();
    // Existing answers are prefilled.
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByLabelText("Your name")).toHaveValue("Sam");

    fireEvent.click(screen.getByRole("radio", { name: "No" }));
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    await waitFor(() => {
      const body = lastPost(fetchMock);
      expect(body).toBeTruthy();
      expect(body.edit_token).toBe("tok-edit");
      expect(body.response_id).toBe("r_1");
      expect(body.answers.q_1).toBe("No");
      expect(body.answers.q_2).toBe("Sam");
    });
    expect(await screen.findByText(/Response submitted/i)).toBeInTheDocument();

    // The response joined this device's stored list with its edit secret.
    const stored = storedResponses();
    expect(stored).toHaveLength(1);
    expect(stored[0].edit_token).toBe("tok-edit");
  });

  it("blocks saving until required questions are answered", async () => {
    const requiredText = {
      ...FORM,
      questions: [
        { id: "q_1", type: "short_text", label: "Your name", required: true },
      ],
    };
    const fetchMock = vi.fn(async (_url, options = {}) => {
      if (options.method === "POST") {
        return okJson({ ok: true, id: "r_1", edit_token: "tok-edit" });
      }
      return okJson({ ok: true, id: "r_1", answers: {} });
    });
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(requiredText, "/s/tok?edit=tok-edit");

    expect(await screen.findByText("Your name")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));

    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });

  it("offers Change my answers on the thank-you card when the form allows changes", async () => {
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_2", edit_token: "fresh-tok" })
        : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(FORM);
    await answerFlowAndSend();

    fireEvent.click(screen.getByRole("button", { name: /Change my answers/i }));
    expect(
      await screen.findByText(/Changing your answers/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Coming?")).toBeInTheDocument();
    expect(screen.getByText("Your name")).toBeInTheDocument();
  });

  it("lands on the completed state, not the intro, when this device has answered", async () => {
    seedResponses([
      {
        id: "r_9",
        edit_token: "stored-tok",
        at: 1727000000000,
        answers: { q_1: "Yes", q_2: "Sam" },
      },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));

    renderResponder(FORM);

    expect(
      await screen.findByText(/You've answered this form/i),
    ).toBeInTheDocument();
    // The fresh-start intro is not the landing.
    expect(screen.queryByRole("button", { name: /^Start/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Change my answers/i }));
    expect(
      await screen.findByText(/Changing your answers/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Yes" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByLabelText("Your name")).toHaveValue("Sam");
  });

  it("lists each stored response in a picker and prefills the one picked", async () => {
    seedResponses([
      {
        id: "r_1",
        edit_token: "tok-one",
        at: 1727000000000,
        answers: { q_1: "Yes", q_2: "Sam" },
      },
      {
        id: "r_2",
        edit_token: "tok-two",
        at: 1727000060000,
        answers: { q_1: "No", q_2: "Jo" },
      },
    ]);
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_2", edit_token: "tok-two" })
        : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(FORM);

    expect(
      await screen.findByText(/You've sent 2 responses/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Change a response/i }));

    // The picker tells the answers apart by time and a content preview.
    expect(
      await screen.findByText(/Which response do you want to change/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Coming\?: Yes/)).toBeInTheDocument();
    expect(screen.getByText(/Coming\?: No/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Coming\?: No/));
    expect(
      await screen.findByText(/Changing your answers/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "No" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByLabelText("Your name")).toHaveValue("Jo");

    // Saving targets THAT response's own id and secret.
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => {
      const body = lastPost(fetchMock);
      expect(body).toBeTruthy();
      expect(body.edit_token).toBe("tok-two");
      expect(body.response_id).toBe("r_2");
      expect(body.answers.q_1).toBe("No");
    });
  });

  it("responds again as a new response, not an edit of the old one", async () => {
    seedResponses([
      {
        id: "r_9",
        edit_token: "stored-tok",
        at: 1727000000000,
        answers: { q_1: "Yes", q_2: "Sam" },
      },
    ]);
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_10", edit_token: "brand-new-tok" })
        : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder({ ...FORM, settings: { ...FORM.settings, allowRefill: true } });

    fireEvent.click(
      await screen.findByRole("button", { name: /Send another response/i }),
    );
    // The form itself, blank — the same page, not a stepped intro.
    fireEvent.click(await screen.findByRole("radio", { name: "No" }));
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));

    await waitFor(() => {
      const body = lastPost(fetchMock);
      expect(body).toBeTruthy();
      expect("response_id" in body).toBe(false);
      expect(body.edit_token).not.toBe("stored-tok");
      expect(body.answers.q_1).toBe("No");
    });

    // Both responses are kept on this device.
    expect(storedResponses()).toHaveLength(2);
  });

  it("hides Send another response when the form takes one answer per browser", async () => {
    const oneOnly = {
      ...FORM,
      settings: { ...FORM.settings, responseLimit: "one", allowRefill: true },
    };
    seedResponses([
      {
        id: "r_9",
        edit_token: "stored-tok",
        at: 1727000000000,
        answers: { q_1: "Yes" },
      },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));

    renderResponder(oneOnly);

    expect(
      await screen.findByText(/one response per browser/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send another response/i })).toBeNull();
    // Editing is still offered.
    expect(
      screen.getByRole("button", { name: /Change my answers/i }),
    ).toBeInTheDocument();
  });

  it("never sends edit material when the form disallows changes", async () => {
    const noEdits = {
      ...FORM,
      settings: { ...FORM.settings, allowEdits: false },
    };
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_3", edit_token: null })
        : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(noEdits);
    await answerFlowAndSend();

    await waitFor(() => {
      const body = lastPost(fetchMock);
      expect(body).toBeTruthy();
      expect("edit_token" in body).toBe(false);
      expect("response_id" in body).toBe(false);
    });

    // No edit link and no way back into an edit view.
    expect(screen.queryByRole("button", { name: /Change my answers/i })).toBeNull();
    expect(screen.queryByText(/Keep this link/i)).toBeNull();
    // The stored record carries no edit secret either.
    const stored = storedResponses();
    expect(stored).toHaveLength(1);
    expect("edit_token" in stored[0]).toBe(false);
  });

  it("strips the edit token from the address bar once read", async () => {
    const seen = [];
    function Probe() {
      seen.push(useLocation().search);
      return null;
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => okJson({ ok: true, id: "r_1", answers: { q_1: "Yes" } })),
    );

    render(
      <MemoryRouter initialEntries={["/s/tok?keep=1&edit=tok-edit"]}>
        <FormResponder token="tok" form={FORM} />
        <Probe />
      </MemoryRouter>,
    );

    // The link still opens the stored answers…
    expect(await screen.findByText(/Changing your answers/i)).toBeInTheDocument();
    // …but the secret is gone from the URL while other params stay.
    expect(seen[0]).toContain("edit=tok-edit");
    expect(seen.at(-1)).toBe("?keep=1");
  });

  it("keeps only the newest 50 stored responses on this device", async () => {
    seedResponses(
      Array.from({ length: 50 }, (_, i) => ({
        id: `r_${i}`,
        edit_token: `t_${i}`,
        at: i,
        answers: { q_1: "Yes" },
      })),
    );
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_new", edit_token: "t_new" })
        : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder({ ...FORM, settings: { ...FORM.settings, allowRefill: true } });
    fireEvent.click(
      await screen.findByRole("button", { name: /Send another response/i }),
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Yes" }));
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);

    const stored = storedResponses();
    expect(stored).toHaveLength(50);
    expect(stored.at(-1).id).toBe("r_new");
    expect(stored[0].id).toBe("r_1");
  });

  it("lands on the intro with a notice when an edit link fails", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: "This form doesn't let you change answers after you send them.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderResponder(FORM, "/s/tok?edit=stale-tok");

    expect(
      await screen.findByText(/doesn't let you change answers/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit/i })).toBeInTheDocument();
  });

  it("keeps what's typed in one question out of another of the same type", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_a", type: "long_text", label: "First story" },
        { id: "q_b", type: "long_text", label: "Second story" },
      ],
    });
    const first = await screen.findByLabelText("First story");
    const second = screen.getByLabelText("Second story");
    fireEvent.change(first, { target: { value: "hello" } });
    expect(first).toHaveValue("hello");
    expect(second).toHaveValue("");
  });

  it("picks Other on a one-pick question and keeps the typed words", async () => {
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST" ? okJson({ ok: true, id: "r_1", edit_token: "t" }) : okJson({}),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_1", type: "choice", label: "Dish", config: { options: ["Salad", "Soup"], allowOther: true } },
      ],
    });
    const other = await screen.findByRole("radio", { name: "Other" });
    fireEvent.click(other);
    expect(other).toHaveAttribute("aria-checked", "true");
    // Words that match an option stay in the box and keep Other picked.
    fireEvent.change(await screen.findByLabelText("Other answer"), { target: { value: "Soup" } });
    expect(screen.getByLabelText("Other answer")).toHaveValue("Soup");
    expect(screen.getByRole("radio", { name: "Other" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Soup" })).toHaveAttribute("aria-checked", "false");
    fireEvent.change(screen.getByLabelText("Other answer"), { target: { value: "Stew" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await waitFor(() => expect(lastPost(fetchMock)?.answers.q_1).toBe("Stew"));
  });

  it("shows the edit link again on a return visit", async () => {
    seedResponses([
      { id: "r_9", edit_token: "stored-tok", at: 1727000000000, answers: { q_1: "Yes" } },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    renderResponder(FORM);
    expect(await screen.findByText(/Keep this link/i)).toBeInTheDocument();
    const values = [...document.querySelectorAll("input")].map((i) => i.value).join(" ");
    expect(`${document.body.textContent} ${values}`).toMatch(/\?edit=stored-tok/);
  });

  it("starts each opened response with fresh fields", async () => {
    seedResponses([
      { id: "r_1", edit_token: "tok-one", at: 1727000000000, answers: { q_f: "0123456789abcdef.pdf" } },
      { id: "r_2", edit_token: "tok-two", at: 1727000060000, answers: {} },
    ]);
    vi.stubGlobal("fetch", vi.fn(async (_url, options = {}) =>
      options.method === "POST" ? okJson({ ok: true, id: "r_1", edit_token: "tok-one" }) : okJson({})));
    renderResponder({
      ...FORM,
      questions: [{ id: "q_f", type: "file", label: "Receipt" }],
    });
    fireEvent.click(await screen.findByRole("button", { name: /Change a response/i }));
    fireEvent.click((await screen.findAllByRole("button", { name: /Sent/ }))[0]);
    expect(await screen.findByText(/Attached:/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Change a response/i }));
    // Saving moved r_1 to the end of the list; open the other one.
    fireEvent.click(await screen.findByText("No answers saved"));
    await screen.findByText(/Changing your answers/i);
    expect(screen.queryByText(/Attached:/)).toBeNull();
  });

  it("sends the question id with every file upload so lunad applies that question's rules", async () => {
    const fetchMock = vi.fn(async (url, _options = {}) =>
      String(url).endsWith("/respond-file") ? okJson({ ok: true, name: "0123456789abcdef.pdf" }) : okJson({}));
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_f", type: "file", label: "Receipt" }],
    });
    await screen.findByText("Receipt");
    const input = document.querySelector('input[type="file"]');
    const pdf = new File(["%PDF-1.1"], "scan.pdf", { type: "application/pdf" });
    fireEvent.change(input, { target: { files: [pdf] } });
    await screen.findByText(/Attached:/);
    const upload = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/respond-file"));
    const sent = /** @type {FormData} */ (upload?.[1]?.body);
    expect(sent.get("question_id")).toBe("q_f");
    expect(sent.get("file")).toBeInstanceOf(File);
  });

  it("reads a picture's description aloud, falling back to the question", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_p", type: "short_text", label: "Dish?", image: "a.png", imageAlt: "A salad bowl" },
        { id: "q_r", type: "short_text", label: "Drink?", image: "b.png" },
      ],
    });
    expect(await screen.findByAltText("A salad bowl")).toBeInTheDocument();
    expect(screen.getByAltText("Picture for “Drink?”")).toBeInTheDocument();
  });
});

/** The POST that carries the answers to /respond, not the file uploads. */
function respondPost(fetchMock) {
  const call = fetchMock.mock.calls.find(
    ([url, o]) => String(url).endsWith("/respond") && o && o.method === "POST",
  );
  return call ? JSON.parse(call[1].body) : null;
}

/** Each upload gets the next name in `names`, in the order the uploads happen. */
function uploadFetch(names) {
  const queue = [...names];
  return vi.fn(async (url, options = {}) => {
    if (String(url).endsWith("/respond-file")) {
      return okJson({ ok: true, name: queue.shift() });
    }
    return options.method === "POST"
      ? okJson({ ok: true, id: "r_1", edit_token: "tok-one" })
      : okJson({});
  });
}

/** The FormData bodies sent to /respond-file, in order. */
function uploadBodies(fetchMock) {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith("/respond-file"))
    .map(([, o]) => /** @type {FormData} */ (o.body));
}

/** jsdom has no canvas, so the signature pad gets a stub context and a PNG blob. */
function stubCanvas() {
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
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function toBlob(cb) {
    cb(new Blob(["png"], { type: "image/png" }));
  });
}

describe("FormResponder capture uploads", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uploads two files and a signature, and sends the names lunad returns", async () => {
    stubCanvas();
    const fetchMock = uploadFetch(["0000000000000001.pdf", "0000000000000002.png", "0000000000000003.png"]);
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_docs", type: "multi_file", label: "Receipts", config: { maxFiles: 3, allowedFiles: "pdf, png" } },
        { id: "q_sig", type: "signature", label: "Sign here" },
      ],
    });

    fireEvent.change(await screen.findByTestId("multi-file-input"), {
      target: {
        files: [
          new File(["%PDF-1.4"], "gas.pdf", { type: "application/pdf" }),
          new File(["png"], "water.png", { type: "image/png" }),
        ],
      },
    });
    expect(await screen.findByText("gas.pdf")).toBeInTheDocument();
    expect(await screen.findByText("water.png")).toBeInTheDocument();

    const canvas = document.querySelector("canvas");
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 40, pointerId: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Use this signature" }));
    expect(await screen.findByText("Signature saved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);

    const bodies = uploadBodies(fetchMock);
    expect(bodies).toHaveLength(3);
    expect(bodies.map((body) => body.get("question_id"))).toEqual(["q_docs", "q_docs", "q_sig"]);
    expect(bodies[0].get("file")).toBeInstanceOf(File);
    expect(bodies[0].get("file").name).toBe("gas.pdf");
    expect(bodies[1].get("file").name).toBe("water.png");
    expect(bodies[2].get("file").name).toBe("signature.png");

    expect(respondPost(fetchMock).answers).toEqual({
      q_docs: ["0000000000000001.pdf", "0000000000000002.png"],
      q_sig: "0000000000000003.png",
    });
  });

  it("shows the server's plain reason when it refuses a file, and keeps that file out of the answer", async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).endsWith("/respond-file")) {
        return new Response(JSON.stringify({ error: "Attach a PDF for this question." }), {
          status: 415,
          headers: { "Content-Type": "application/json" },
        });
      }
      return options.method === "POST" ? okJson({ ok: true, id: "r_1" }) : okJson({});
    });
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_docs", type: "multi_file", label: "Receipts", config: { maxFiles: 3 } }],
    });

    fireEvent.change(await screen.findByTestId("multi-file-input"), {
      target: { files: [new File(["scan"], "scan.pdf", { type: "application/pdf" })] },
    });
    expect(await screen.findByText("Attach a PDF for this question.")).toBeInTheDocument();
    expect(screen.queryByText("notes.txt")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(respondPost(fetchMock).answers).toEqual({});
  });
});

function sendOk() {
  return vi.fn(async (_url, options = {}) =>
    options.method === "POST" ? okJson({ ok: true, id: "r_1", edit_token: "tok-one" }) : okJson({}));
}

const NAME_ONLY = {
  ...FORM,
  questions: [{ id: "q_2", type: "short_text", label: "Your name" }],
};

describe("FormResponder form settings", () => {
  it("uses the submit button text the form sets", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, submitText: "Register" } });
    expect(await screen.findByRole("button", { name: /Register/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Submit/ })).toBeNull();
  });

  it("fills answers from the link only when the form allows it", async () => {
    vi.stubGlobal("fetch", sendOk());
    const { unmount } = renderResponder(
      { ...NAME_ONLY, settings: { ...FORM.settings, prefillFromUrl: true } },
      "/s/tok?q_2=Mia",
    );
    expect(await screen.findByRole("textbox")).toHaveValue("Mia");
    unmount();
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, prefillFromUrl: false } }, "/s/tok?q_2=Mia");
    expect(await screen.findByRole("textbox")).toHaveValue("");
  });

  it("saves a draft while typing when autosave is on, and clears it after sending", async () => {
    vi.stubGlobal("fetch", sendOk());
    const key = draftKey("tok", formFingerprint(NAME_ONLY.questions));
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: true } });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Sam" } });
    await waitFor(() => expect(loadDraft(key)?.answers).toEqual({ q_2: "Sam" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(loadDraft(key)).toBeNull();
  });

  it("writes no draft when autosave is off", async () => {
    vi.stubGlobal("fetch", sendOk());
    const key = draftKey("tok", formFingerprint(NAME_ONLY.questions));
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: false } });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Sam" } });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(loadDraft(key)).toBeNull();
  });

  it("restores a saved draft only when autosave is on", async () => {
    vi.stubGlobal("fetch", sendOk());
    const key = draftKey("tok", formFingerprint(NAME_ONLY.questions));
    saveDraft(key, { answers: { q_2: "Ada" }, pageIndex: 0, questions: NAME_ONLY.questions });
    const { unmount } = renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: true } });
    expect(await screen.findByRole("textbox")).toHaveValue("Ada");
    unmount();
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: false } });
    expect(await screen.findByRole("textbox")).toHaveValue("");
  });

  it("shows Send another response after sending only when the form allows it, with its own words", async () => {
    vi.stubGlobal("fetch", sendOk());
    const { unmount } = renderResponder(NAME_ONLY);
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(screen.queryByRole("button", { name: /Send another response/i })).toBeNull();
    unmount();
    localStorage.clear();
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, allowRefill: true, refillText: "Add a guest" } });
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    expect(await screen.findByRole("button", { name: /Add a guest/i })).toBeInTheDocument();
  });

  it("goes to the redirect address after sending", async () => {
    vi.stubGlobal("fetch", sendOk());
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: original.origin, href: original.href, assign },
    });
    try {
      renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, redirectUrl: "https://example.com/thanks" } });
      fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
      expect(await screen.findByText("Taking you to the next page.")).toBeInTheDocument();
      // The thank-you stays up for a moment before the page changes.
      expect(assign).not.toHaveBeenCalled();
      await waitFor(() => expect(assign).toHaveBeenCalledWith("https://example.com/thanks"));
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("never sends a saved edit on to the redirect address", async () => {
    const fetchMock = vi.fn(async (_url, options = {}) =>
      options.method === "POST"
        ? okJson({ ok: true, id: "r_1", edit_token: "tok-edit" })
        : okJson({ ok: true, id: "r_1", answers: { q_1: "Yes", q_2: "Sam" } }));
    vi.stubGlobal("fetch", fetchMock);
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: original.origin, href: original.href, assign },
    });
    try {
      renderResponder(
        { ...FORM, settings: { ...FORM.settings, redirectUrl: "https://example.com/thanks" } },
        "/s/tok?edit=tok-edit",
      );
      fireEvent.click(await screen.findByRole("radio", { name: "No" }));
      fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
      expect(await screen.findByText(/Response submitted/i)).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 1600));
      expect(screen.queryByText(/Taking you to the next page/i)).toBeNull();
      expect(assign).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("labels the send button Submit when the form sets no button text", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(NAME_ONLY);
    expect(await screen.findByRole("button", { name: /^Submit$/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send answers/i })).toBeNull();
  });

  it("clears the answers when Send another response is pressed", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, allowRefill: true, allowEdits: false, autoSave: false } });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Sam" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    fireEvent.click(await screen.findByRole("button", { name: /Send another response/i }));
    expect(await screen.findByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("button", { name: /Submit/i })).toBeInTheDocument();
  });

  it("shows Send another response on a return visit only when the form allows it", async () => {
    seedResponses([
      {
        id: "r_9",
        edit_token: "stored-tok",
        at: 1727000000000,
        answers: { q_1: "Yes", q_2: "Sam" },
      },
    ]);
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    const { unmount } = renderResponder(FORM);
    expect(await screen.findByText(/You've answered this form/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send another response/i })).toBeNull();
    unmount();
    renderResponder({ ...FORM, settings: { ...FORM.settings, allowRefill: true, refillText: "Add a guest" } });
    expect(await screen.findByRole("button", { name: /Add a guest/i })).toBeInTheDocument();
  });

  it("shows the server's closed and full message before the form's own text", async () => {
    const { unmount } = render(
      <MemoryRouter>
        <FormResponder
          token="tok"
          form={{ ...FORM, settings: { closedMessage: "Owner text." } }}
          accepting={false}
          closedMessage="Thanks, RSVPs closed on Friday."
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Thanks, RSVPs closed on Friday.")).toBeInTheDocument();
    expect(screen.queryByText("Owner text.")).toBeNull();
    unmount();
    render(
      <MemoryRouter>
        <FormResponder token="tok" form={{ ...FORM, settings: {} }} full closedMessage="Sold out for today." />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Sold out for today.")).toBeInTheDocument();
  });

  it("explains the closed and full screens with a default sentence when no message is set", async () => {
    const { unmount } = render(
      <MemoryRouter>
        <FormResponder token="tok" form={{ ...FORM, settings: {} }} accepting={false} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Reunion RSVP" })).toBeInTheDocument();
    expect(screen.getByText(/isn't collecting answers/i)).toBeInTheDocument();
    unmount();
    render(
      <MemoryRouter>
        <FormResponder token="tok" form={{ ...FORM, settings: {} }} full />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Reunion RSVP" })).toBeInTheDocument();
    expect(screen.getByText(/all the answers it can take/i)).toBeInTheDocument();
  });

  it("ignores a redirect address that is not http or https", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, redirectUrl: "javascript:alert(1)" } });
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(screen.queryByText(/Taking you to the next page/i)).toBeNull();
  });

  it("uses the closed and full messages the form sets", async () => {
    vi.stubGlobal("fetch", sendOk());
    const { unmount } = render(
      <MemoryRouter>
        <FormResponder token="tok" form={{ ...FORM, settings: { closedMessage: "Back in March." } }} accepting={false} />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Back in March.")).toBeInTheDocument();
    unmount();
    render(
      <MemoryRouter>
        <FormResponder token="tok" form={{ ...FORM, settings: { fullMessage: "Sold out." } }} full />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Sold out.")).toBeInTheDocument();
  });
});

describe("FormResponder pages", () => {
  const PAGED = {
    ...FORM,
    questions: [
      { id: "q_a", type: "short_text", label: "First thing", required: true },
      { id: "s_2", type: "section", label: "Page two", help: "Almost done" },
      { id: "q_b", type: "short_text", label: "Second thing" },
    ],
  };

  it("walks the sections one page at a time and sends from the last", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(PAGED);
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    expect(screen.queryByText("Second thing")).toBeNull();
    expect(screen.queryByRole("button", { name: /Submit/i })).toBeNull();

    // A required question blocks Next.
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(screen.queryByText("Second thing")).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "One" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page two")).toBeInTheDocument();
    expect(screen.getByText("Almost done")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("First thing")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("First thing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Two" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_a: "One", q_b: "Two" });
  });

  it("hides a section and every question under it until the next section", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...FORM,
      questions: [
        CHOICE,
        { id: "s_2", type: "section", label: "Guests", logic: { conditions: answered("q_1"), actions: ["hide"] } },
        { id: "q_2", type: "short_text", label: "Guest name" },
        { id: "s_3", type: "section", label: "Last page" },
        { id: "q_3", type: "short_text", label: "Last thing" },
      ],
    });
    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Last page")).toBeInTheDocument();
    expect(screen.queryByText("Guests")).toBeNull();
    expect(screen.queryByLabelText("Guest name")).toBeNull();
  });

  it("follows a section's route and skips the pages it jumps over", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...FORM,
      // The first page jumps straight to the landing page.
      questions: [
        { id: "s_1", type: "section", label: "Start", afterSection: "s_3" },
        { id: "q_a", type: "short_text", label: "First thing" },
        { id: "s_2", type: "section", label: "Skipped page" },
        { id: "q_b", type: "short_text", label: "Hidden thing" },
        { id: "s_3", type: "section", label: "Landing page" },
        { id: "q_c", type: "short_text", label: "Last thing" },
      ],
    });
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Landing page")).toBeInTheDocument();
    expect(screen.queryByText("Hidden thing")).toBeNull();
  });

  it("routes by answer and leaves answers on skipped pages out of the send", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_1", type: "choice", label: "Coming?", config: { options: ["Yes", "No"], routes: { No: "s_3" } } },
        { id: "s_2", type: "section", label: "Guests" },
        { id: "q_2", type: "number", label: "How many guests" },
        { id: "s_3", type: "section", label: "Last page" },
        { id: "q_3", type: "short_text", label: "Last thing" },
      ],
    });
    fireEvent.click(await screen.findByRole("radio", { name: "Yes" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(await screen.findByLabelText("How many guests"), { target: { value: "-x" } });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(await screen.findByRole("radio", { name: "No" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Last page")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText("How many guests")).toBeNull());
    fireEvent.change(screen.getByLabelText("Last thing"), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: /send|submit/i }));
    await waitFor(() => expect(lastPost(fetchMock).answers).toEqual({ q_1: "No", q_3: "Hi" }));
  });

  it("keeps typed answers when Back returns to a page, then sends every page", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(PAGED);
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "One" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Page two")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("textbox")).toHaveValue("One");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Two" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_a: "One", q_b: "Two" });
  });

  it("blocks Next while a required answer on this page is empty", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(PAGED);
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
    expect(screen.queryByText("Page two")).toBeNull();
  });

  it("an answer route to submit replaces Next with Submit and sends from this page", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_1",
          type: "choice",
          label: "Coming?",
          config: { options: ["Yes", "No"], routes: { No: "submit" } },
        },
        { id: "s_2", type: "section", label: "Guests" },
        { id: "q_2", type: "short_text", label: "Guest name", required: true },
      ],
    });
    fireEvent.click(await screen.findByRole("radio", { name: "No" }));
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_1: "No" });
  });

  it("Back returns to the page the person came from, not the one before it in order", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_1",
          type: "choice",
          label: "Coming?",
          config: { options: ["Yes", "No"], routes: { Yes: "s_3" } },
        },
        { id: "s_2", type: "section", label: "Guests" },
        { id: "q_2", type: "short_text", label: "Guest name" },
        { id: "s_3", type: "section", label: "Last page" },
        { id: "q_3", type: "short_text", label: "Last thing" },
      ],
    });
    fireEvent.click(await screen.findByRole("radio", { name: "Yes" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Last page")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Coming?")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
    expect(screen.queryByText("Guests")).toBeNull();
  });
});

describe("FormResponder payments", () => {
  const PAY = {
    id: "q_pay",
    type: "payment",
    label: "Ticket",
    required: true,
    config: { amountMode: "fixed", amountMinor: 1250, currency: "usd", publishableKey: "pk_test_x" },
  };
  const PAY_FORM = { ...FORM, questions: [PAY] };

  afterEach(() => {
    delete (/** @type {any} */ (window)).Stripe;
  });

  /** A stand-in for Stripe.js: `window.Stripe` builds a payment element and confirms payments. */
  function mockStripe() {
    const confirmPayment = vi.fn(async () => ({ paymentIntent: { status: "succeeded", id: "pi_123" } }));
    const create = vi.fn(() => ({ mount: vi.fn(), destroy: vi.fn() }));
    const elements = vi.fn(() => ({ create }));
    /** @type {any} */ (window).Stripe = vi.fn(() => ({ elements, confirmPayment }));
    return { confirmPayment };
  }

  /** Answers the payment-intent route, and refuses the first send when asked to. */
  function payFetch({ refuseFirstSubmit = false } = {}) {
    let refused = false;
    return vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (path.endsWith("/payment-intent")) {
        const asked = JSON.parse(options.body || "{}");
        return okJson({
          id: "pi_123",
          paid: Boolean(asked.intent_id),
          client_secret: "pi_123_secret",
          publishable_key: "pk_test_x",
          amount_label: "$12.50",
        });
      }
      if (path.endsWith("/respond") && options.method === "POST") {
        if (refuseFirstSubmit && !refused) {
          refused = true;
          return new Response(
            JSON.stringify({ error: "Luna could not confirm your payment. Press Submit again." }),
            { status: 402, headers: { "Content-Type": "application/json" } },
          );
        }
        return okJson({ ok: true, id: "r_1", edit_token: "tok-one" });
      }
      return okJson({});
    });
  }

  function intentCalls(fetchMock) {
    return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/payment-intent"));
  }

  async function payNow() {
    fireEvent.click(await screen.findByRole("button", { name: "Pay $12.50" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));
    await screen.findByText("Paid");
  }

  it("pays with the payment widget, then sends the intent id as the answer", async () => {
    const { confirmPayment } = mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(PAY_FORM);

    await payNow();
    expect(confirmPayment).toHaveBeenCalledTimes(1);
    // The intent is asked for with the answers so far, before any card is entered.
    // It also carries this browser's payment session so a reload can find the
    // intent again instead of starting a second charge.
    expect(JSON.parse(intentCalls(fetchMock)[0][1].body)).toEqual({
      answers: {},
      payment_session: expect.any(String),
    });

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(respondPost(fetchMock).answers).toEqual({ q_pay: "pi_123" });
  });

  it("holds Submit on the last page with a plain line until the payment is made", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    renderResponder(PAY_FORM);

    expect(await screen.findByText("Pay above to send.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit/i })).toBeDisabled();

    await payNow();
    expect(screen.queryByText("Pay above to send.")).toBeNull();
    expect(screen.getByRole("button", { name: /Submit/i })).toBeEnabled();
  });

  it("shows the amount from the question's fixed price in its own currency", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    renderResponder(PAY_FORM);
    // The estimate is shown before Stripe is opened, formatted as money.
    expect(await screen.findByRole("button", { name: "Pay $12.50" })).toBeInTheDocument();
  });

  it("shows plain Pay when no amount can be worked out", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    renderResponder({
      ...FORM,
      questions: [{ id: "q_pay", type: "payment", label: "Ticket", required: true, config: { amountMode: "fixed", currency: "usd" } }],
    });
    expect(await screen.findByRole("button", { name: /^Pay$/ })).toBeInTheDocument();
  });

  it("keeps the payment answer out of the saved draft", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    const form = {
      ...FORM,
      settings: { ...FORM.settings, autoSave: true },
      questions: [PAY, { id: "q_2", type: "short_text", label: "Your name" }],
    };
    const key = draftKey("tok", formFingerprint(form.questions));
    renderResponder(form);

    await payNow();
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Sam" } });
    await waitFor(() => expect(loadDraft(key)?.answers).toEqual({ q_2: "Sam" }));
  });

  it("asks for the payment again when the server refuses it, and lunad hands back the same one", async () => {
    mockStripe();
    const fetchMock = payFetch({ refuseFirstSubmit: true });
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(PAY_FORM);

    await payNow();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText(/could not confirm your payment/i)).toBeInTheDocument();
    // The stale payment is cleared; the id is kept so paying again does not charge twice.
    expect(screen.queryByText("Paid")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: /^Pay/ }));
    await screen.findByText("Paid");
    expect(JSON.parse(intentCalls(fetchMock)[1][1].body).intent_id).toBe("pi_123");

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(respondPost(fetchMock).answers).toEqual({ q_pay: "pi_123" });
  });

  it("sends the frozen form version when starting a payment", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(PAY_FORM, "/s/tok", { version: "frozen-pay" });

    fireEvent.click(await screen.findByRole("button", { name: "Pay $12.50" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));
    await screen.findByText("Paid");

    expect(JSON.parse(intentCalls(fetchMock)[0][1].body).form_version).toBe("frozen-pay");
  });

  it("ignores a paid intent left by another browser session", async () => {
    localStorage.setItem(
      "lunaform_payments_tok",
      JSON.stringify({
        q_pay: {
          intentId: "pi_other",
          paid: true,
          amount: "$12.50",
          session: "another-tab",
        },
      }),
    );
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    renderResponder(PAY_FORM);

    expect(await screen.findByRole("button", { name: "Pay $12.50" })).toBeInTheDocument();
    expect(screen.queryByText("Paid")).toBeNull();
  });

  it("remembers a payment across a reload and does not ask to pay again", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = renderResponder(PAY_FORM);
    await payNow();
    first.unmount();

    renderResponder(PAY_FORM);
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit/i })).toBeEnabled();
    expect(intentCalls(fetchMock)).toHaveLength(1);
  });

  it("shows a formula price in whole currency units", async () => {
    const form = {
      ...FORM,
      questions: [
        { id: "q_n", type: "number", label: "Tickets" },
        {
          ...PAY,
          config: {
            ...PAY.config,
            amountMode: "formula",
            amountFormula: "{q_n} * 5",
          },
        },
      ],
    };
    renderResponder(form);
    fireEvent.change(screen.getByLabelText("Tickets"), { target: { value: "3" } });

    expect(await screen.findByText(/15[.,]00/)).toBeInTheDocument();
    expect(screen.queryByText(/0[.,]15/)).toBeNull();
  });

  it("lets a paid answer send after the form closes", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = renderResponder(PAY_FORM);
    await payNow();
    first.unmount();

    renderResponder(PAY_FORM, "/s/tok", { accepting: false });
    expect(
      await screen.findByText("Your payment went through. Send your answers to finish."),
    ).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: /Submit/i });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await screen.findByText(/Response submitted/i);
  });

  it("reopens a closed form to finish a redirect payment", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = renderResponder(PAY_FORM);
    fireEvent.click(await screen.findByRole("button", { name: "Pay $12.50" }));
    await screen.findByRole("button", { name: "Pay now" });
    first.unmount();

    renderResponder(PAY_FORM, "/s/tok?payment_return=1", { accepting: false });
    expect(
      await screen.findByText("Finish your payment to send your answers."),
    ).toBeInTheDocument();
  });

  it("lets a paid answer send after the form fills", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    const first = renderResponder(PAY_FORM);
    await payNow();
    first.unmount();

    renderResponder(PAY_FORM, "/s/tok", { full: true });
    expect(
      await screen.findByText("Your payment went through. Send your answers to finish."),
    ).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: /Submit/i });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await screen.findByText(/Response submitted/i);
  });

  it("clears the payment when the price changes after paying", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    const form = {
      ...FORM,
      questions: [
        { id: "q_n", type: "number", label: "Tickets" },
        { ...PAY, config: { ...PAY.config, amountMode: "formula", amountFormula: "={q_n} * 1000" } },
      ],
    };
    renderResponder(form);
    fireEvent.change(screen.getByLabelText("Tickets"), { target: { value: "2" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Pay/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));
    await screen.findByText("Paid");

    fireEvent.change(screen.getByLabelText("Tickets"), { target: { value: "3" } });
    await waitFor(() => expect(screen.queryByText("Paid")).toBeNull());
  });

  it("holds Submit for a visible payment even when the builder marks it optional", async () => {
    mockStripe();
    vi.stubGlobal("fetch", payFetch());
    renderResponder({ ...FORM, questions: [{ ...PAY, required: false }] });
    expect(await screen.findByText("Pay above to send.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit/i })).toBeDisabled();
  });

  it("does not ask to pay again when editing a sent response", async () => {
    mockStripe();
    const fetchMock = payFetch();
    vi.stubGlobal("fetch", fetchMock);
    seedResponses([{ id: "r_1", edit_token: "tok-one", at: 1, answers: { q_pay: "pi_123" } }]);
    renderResponder({ ...PAY_FORM, settings: { ...PAY_FORM.settings, allowEdits: true } });
    fireEvent.click(await screen.findByRole("button", { name: /Change my answers/i }));
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.queryByText("Pay above to send.")).toBeNull();
    expect(screen.getByRole("button", { name: /Submit|Save/i })).toBeEnabled();
    expect(intentCalls(fetchMock)).toHaveLength(0);
  });

  it("keeps the saved payment when an edit save is refused", async () => {
    mockStripe();
    const fetchMock = payFetch({ refuseFirstSubmit: true });
    vi.stubGlobal("fetch", fetchMock);
    seedResponses([{ id: "r_1", edit_token: "tok-one", at: 1, answers: { q_pay: "pi_123" } }]);
    renderResponder({ ...PAY_FORM, settings: { ...PAY_FORM.settings, allowEdits: true } });
    fireEvent.click(await screen.findByRole("button", { name: /Change my answers/i }));
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Submit|Save/i }));
    expect(await screen.findByText(/could not confirm your payment/i)).toBeInTheDocument();
    expect(screen.getByText("Paid")).toBeInTheDocument();
  });
});

/** A condition group that is true once the question has an answer. */
function answered(questionId) {
  return {
    type: "group",
    operator: "and",
    items: [{ type: "condition", questionId, op: "is_not_empty" }],
  };
}

const CHOICE = { id: "q_1", type: "choice", label: "Coming?", config: { options: ["Yes", "No"] } };

describe("FormResponder logic states", () => {
  it("shows a question only once its rule is met", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...FORM,
      questions: [
        CHOICE,
        { id: "q_2", type: "short_text", label: "Your name", logic: { conditions: answered("q_1"), actions: ["show"] } },
      ],
    });
    expect(await screen.findByRole("radio", { name: "Yes" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Your name")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    expect(await screen.findByLabelText("Your name")).toBeInTheDocument();
  });

  it("does not ask for a required question while its rule keeps it hidden", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        CHOICE,
        {
          id: "q_2",
          type: "short_text",
          label: "Your name",
          required: true,
          logic: { conditions: answered("q_1"), actions: ["show"] },
        },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({});
  });

  it("hides a question, leaves its answer out of the send, and brings the answer back", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_t", type: "short_text", label: "Trigger" },
        { id: "q_2", type: "short_text", label: "Guest name", logic: { conditions: answered("q_t"), actions: ["hide"] } },
      ],
    });
    fireEvent.change(await screen.findByLabelText("Guest name"), { target: { value: "Sam" } });
    fireEvent.change(screen.getByLabelText("Trigger"), { target: { value: "x" } });
    await waitFor(() => expect(screen.queryByLabelText("Guest name")).toBeNull());

    // Clearing the trigger shows the question again with its earlier answer.
    fireEvent.change(screen.getByLabelText("Trigger"), { target: { value: "" } });
    expect(await screen.findByLabelText("Guest name")).toHaveValue("Sam");

    fireEvent.change(screen.getByLabelText("Trigger"), { target: { value: "x" } });
    await waitFor(() => expect(screen.queryByLabelText("Guest name")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_t: "x" });
  });

  it("requires a question only once its rule is met", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        CHOICE,
        { id: "q_2", type: "short_text", label: "Your name", logic: { conditions: answered("q_1"), actions: ["require"] } },
      ],
    });
    expect(await screen.findByLabelText("Your name")).toBeInTheDocument();
    expect(screen.queryByText(/· required/)).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    expect(await screen.findByText(/· required/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();

    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Sam" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_1: "Yes", q_2: "Sam" });
  });

  it("makes a question read-only and skips its required check while its rule disables it", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        CHOICE,
        {
          id: "q_2",
          type: "short_text",
          label: "Your name",
          required: true,
          logic: { conditions: answered("q_1"), actions: ["disable"] },
        },
      ],
    });
    const input = await screen.findByLabelText("Your name");
    expect(input).toBeEnabled();
    expect(input).not.toHaveAttribute("aria-disabled");

    fireEvent.click(screen.getByRole("radio", { name: "Yes" }));
    await waitFor(() => expect(screen.getByLabelText("Your name")).toBeDisabled());
    expect(screen.getByLabelText("Your name")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText(/· required/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_1: "Yes" });
  });

  it("draws the newer answer types and sends their real values", async () => {
    const form = {
      ...FORM,
      questions: [
        { id: "q_a", type: "agree", label: "I agree to the terms", required: true },
        { id: "q_r", type: "rating", label: "How was it", config: { max: 5 } },
        { id: "q_t", type: "time", label: "Pick-up time" },
        { id: "q_n", type: "auto_id", label: "Ticket number" },
      ],
    };
    const fetchMock = vi.fn(async () => okJson({ ok: true, id: "r_1", edit_token: "tok-edit" }));
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(form);

    // A required checkbox stays unanswered until it is ticked, and Luna's own numbering is never shown.
    expect(screen.queryByText("Ticket number")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();

    fireEvent.click(screen.getByLabelText("I agree to the terms"));
    fireEvent.click(screen.getByRole("radio", { name: "4 of 5 stars" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_a: true, q_r: 4 });
  });
});

/** Today on this device's clock as YYYY-MM-DD, the value a date input's min attribute should hold. */
function localDay() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

describe("FormResponder answer types", () => {
  it("explains an invalid phone number inline and does not send", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({ ...FORM, questions: [{ id: "q_p", type: "phone", label: "Phone" }] });
    fireEvent.change(await screen.findByLabelText("Phone"), { target: { value: "call me" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(
      await screen.findByText("Use only digits, spaces, and the symbols + - ( ) . in a phone number."),
    ).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });

  it("hides a password by default and shows it only after Show is pressed", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({ ...FORM, questions: [{ id: "q_s", type: "password", label: "Account password" }] });
    expect(await screen.findByLabelText("Account password")).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByLabelText("Account password")).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.getByLabelText("Account password")).toHaveAttribute("type", "password");
  });

  it("sets today as the earliest date a noPast date answer accepts", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...FORM,
      questions: [{ id: "q_d", type: "date", label: "Visit day", config: { noPast: true } }],
    });
    expect(await screen.findByText("Visit day")).toBeInTheDocument();
    expect(document.getElementById("q-q_d-field")).toHaveAttribute("min", localDay());
  });

  it("rejects a past date when the question says no past dates", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_d", type: "date", label: "Visit day", config: { noPast: true } }],
    });
    await screen.findByText("Visit day");
    fireEvent.change(document.getElementById("q-q_d-field"), { target: { value: "2000-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("Pick today or a later date.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });

  it("accepts a date with a time when the question includes time", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_d", type: "date", label: "Visit", config: { includeTime: true } }],
    });
    await screen.findByText("Visit");
    fireEvent.change(document.getElementById("q-q_d-field"), { target: { value: "2026-03-14T09:30" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_d: "2026-03-14T09:30" });
  });

  it("sends a valid answer for every text and date type", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_n", type: "short_text", label: "Name" },
        { id: "q_l", type: "long_text", label: "Notes" },
        { id: "q_e", type: "email", label: "Email" },
        { id: "q_p", type: "phone", label: "Phone" },
        { id: "q_u", type: "url", label: "Website" },
        { id: "q_s", type: "password", label: "Password" },
        { id: "q_d", type: "date", label: "Day" },
        { id: "q_t", type: "time", label: "Time" },
        { id: "q_r", type: "date_range", label: "Dates" },
      ],
    });
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Sam" } });
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Two lines\nof notes" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "sam@example.com" } });
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "+1 (555) 010-2030" } });
    fireEvent.change(screen.getByLabelText("Website"), { target: { value: "https://example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter22" } });
    fireEvent.change(document.getElementById("q-q_d-field"), { target: { value: "2026-03-14" } });
    fireEvent.change(document.getElementById("q-q_t-field"), { target: { value: "09:30" } });
    fireEvent.change(document.getElementById("q-q_r-field-start"), { target: { value: "2026-03-01" } });
    fireEvent.change(document.getElementById("q-q_r-field-end"), { target: { value: "2026-03-05" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({
      q_n: "Sam",
      q_l: "Two lines\nof notes",
      q_e: "sam@example.com",
      q_p: "+1 (555) 010-2030",
      q_u: "https://example.com",
      q_s: "hunter22",
      q_d: "2026-03-14",
      q_t: "09:30",
      q_r: { start: "2026-03-01", end: "2026-03-05" },
    });
  });
});

describe("FormResponder switches, ranking and matrix", () => {
  it("sends an untouched switch as off and a switched one as on", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_t", type: "toggle", label: "Email me updates" }],
    });

    const sw = await screen.findByRole("switch", { name: "Email me updates" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Off")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_t: false });
  });

  it("sends a switched-on toggle as true", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_t", type: "toggle", label: "Email me updates" }],
    });

    fireEvent.click(await screen.findByRole("switch", { name: "Email me updates" }));
    expect(screen.getByText("On")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_t: true });
  });

  it("starts a ranking in the option order and blocks sending until the person moves or keeps it", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_rk",
          type: "ranking",
          label: "Favorite fruit",
          required: true,
          config: { options: ["Apples", "Pears", "Plums"] },
        },
      ],
    });

    const items = await screen.findAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Apples");
    expect(items[1]).toHaveTextContent("Pears");
    expect(items[2]).toHaveTextContent("Plums");

    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });

  it("submits a ranking after the person moves an option", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_rk",
          type: "ranking",
          label: "Favorite fruit",
          required: true,
          config: { options: ["Apples", "Pears", "Plums"] },
        },
      ],
    });

    fireEvent.click(await screen.findByRole("button", { name: "Move Pears up" }));
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Pears");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_rk: ["Pears", "Apples", "Plums"] });
  });

  it("submits a ranking kept in its starting order with Keep this order", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_rk",
          type: "ranking",
          label: "Favorite fruit",
          required: true,
          config: { options: ["Apples", "Pears", "Plums"] },
        },
      ],
    });

    fireEvent.click(await screen.findByRole("button", { name: "Keep this order" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_rk: ["Apples", "Pears", "Plums"] });
  });

  it("submits a matrix only after every row has a pick", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_m",
          type: "matrix",
          label: "Rate the trip",
          required: true,
          config: { rows: ["Food", "Service"], columns: ["Poor", "Good"] },
        },
      ],
    });

    const food = await screen.findByRole("radiogroup", { name: "Food" });
    const service = screen.getByRole("radiogroup", { name: "Service" });
    fireEvent.click(within(food).getByRole("radio", { name: "Good" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();

    fireEvent.click(within(service).getByRole("radio", { name: "Poor" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_m: { Food: "Good", Service: "Poor" } });
  });
});

describe("FormResponder number answers (rating, scale, slider)", () => {
  it("picks a star rating, sends it as a number, and blocks sending while it is empty", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_r", type: "rating", label: "How was it", required: true, config: { max: 5 } }],
    });

    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "3 of 5 stars" }));
    expect(screen.getByRole("radio", { name: "3 of 5 stars" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_r: 3 });
  });

  it("treats a rating pressed a second time as cleared, which blocks sending", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_r", type: "rating", label: "How was it", required: true, config: { max: 5 } }],
    });

    fireEvent.click(await screen.findByRole("radio", { name: "2 of 5 stars" }));
    fireEvent.click(screen.getByRole("radio", { name: "2 of 5 stars" }));
    expect(screen.getByRole("radio", { name: "2 of 5 stars" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });

  it("picks a number on a scale with end labels and sends it as a number", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        {
          id: "q_s",
          type: "scale",
          label: "How likely to recommend",
          required: true,
          config: { min: 0, max: 10, minLabel: "Not likely", maxLabel: "Very likely" },
        },
      ],
    });

    expect(await screen.findByText("Not likely")).toBeInTheDocument();
    expect(screen.getByText("Very likely")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "0" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "10" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "7" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_s: 7 });
  });

  it("starts a slider unset, sends the chosen value as a number, and blocks sending while unset", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_l", type: "slider", label: "Volume", required: true, config: { min: 0, max: 100, step: 5 } },
      ],
    });

    expect(await screen.findByTestId("slider-value")).toHaveTextContent("Not set");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();

    fireEvent.change(screen.getByRole("slider"), { target: { value: "40" } });
    expect(screen.getByTestId("slider-value")).toHaveTextContent("40");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_l: 40 });
  });

  it("clears a slider answer with Clear and blocks sending again", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_l", type: "slider", label: "Volume", required: true, config: { min: 0, max: 100 } }],
    });

    fireEvent.change(await screen.findByRole("slider"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByTestId("slider-value")).toHaveTextContent("Not set");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    expect(await screen.findByText("This one needs an answer.")).toBeInTheDocument();
    expect(lastPost(fetchMock)).toBeNull();
  });
});

describe("FormResponder field options", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const FRUITS = ["Apples", "Bananas", "Cherries"];
  // With Math.random at 0, Fisher-Yates turns FRUITS into this order.
  const FRUITS_SHUFFLED = ["Bananas", "Cherries", "Apples"];

  function formWith(questions) {
    return { ...FORM, questions };
  }

  it("hides a label from sight but keeps it as the field name for screen readers", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_h", type: "short_text", label: "Your name", hideLabel: true }]));
    expect(await screen.findByText("Your name")).toHaveClass("sr-only");
    expect(screen.getByRole("textbox", { name: "Your name" })).toBeInTheDocument();
  });

  it("shows a label on screen when hideLabel is off", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_h", type: "short_text", label: "Your name" }]));
    expect(await screen.findByText("Your name")).not.toHaveClass("sr-only");
  });

  it("puts help text below the answer by default", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_2", type: "short_text", label: "Your name", help: "First and last name" }]));
    const help = await screen.findByText("First and last name");
    const field = document.querySelector("#q-q_2 fieldset");
    const label = screen.getByText("Your name");
    expect(field.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(label.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("puts help text between the label and the answer when helpPosition is above", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([
      { id: "q_2", type: "short_text", label: "Your name", help: "First and last name", helpPosition: "above" },
    ]));
    const help = await screen.findByText("First and last name");
    const field = document.querySelector("#q-q_2 fieldset");
    const label = screen.getByText("Your name");
    expect(label.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(help.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("starts a text answer with its prefill", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_2", type: "short_text", label: "Your name", prefill: "Ben" }]));
    expect(await screen.findByRole("textbox", { name: "Your name" })).toHaveValue("Ben");
  });

  it("sends a prefilled answer as it stands when the person does not change it", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([{ id: "q_2", type: "short_text", label: "Your name", prefill: "Ben" }]));
    fireEvent.click(await screen.findByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_2: "Ben" });
  });

  it("lets a link prefill replace the question's own prefill", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(
      {
        ...formWith([{ id: "q_2", type: "short_text", label: "Your name", prefill: "Ben" }]),
        settings: { ...FORM.settings, prefillFromUrl: true },
      },
      "/s/tok?q_2=Mia",
    );
    expect(await screen.findByRole("textbox", { name: "Your name" })).toHaveValue("Mia");
  });

  it("starts a number answer with its prefill as a number", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([{ id: "q_n", type: "number", label: "Guests", prefill: "4" }]));
    expect(await screen.findByRole("spinbutton", { name: "Guests" })).toHaveValue(4);
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_n: 4 });
  });

  it("starts a date with its prefill", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_d", type: "date", label: "Visit day", prefill: "2030-01-02" }]));
    await screen.findByText("Visit day");
    expect(document.getElementById("q-q_d-field")).toHaveValue("2030-01-02");
  });

  it("starts a date with today's local date when prefillToday is on", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_d", type: "date", label: "Start day", config: { prefillToday: true } }]));
    await screen.findByText("Start day");
    expect(document.getElementById("q-q_d-field")).toHaveValue(localDay());
  });

  it("starts a time with its prefill", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_t", type: "time", label: "Pick-up time", prefill: "09:30" }]));
    await screen.findByText("Pick-up time");
    expect(document.getElementById("q-q_t-field")).toHaveValue("09:30");
  });

  it("picks the choice option that matches its prefill and sends it", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_c", type: "choice", label: "Coming?", prefill: "No", config: { options: ["Yes", "No"] } },
    ]));
    expect(await screen.findByRole("radio", { name: "No" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Yes" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_c: "No" });
  });

  it("ignores a choice prefill that matches no option", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([
      { id: "q_c", type: "choice", label: "Coming?", prefill: "Maybe", config: { options: ["Yes", "No"] } },
    ]));
    expect(await screen.findByRole("radio", { name: "Yes" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "No" })).not.toBeChecked();
  });

  it("starts a multi choice answer with its matching option checked", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_m", type: "multi_choice", label: "Bringing", prefill: "Bananas", config: { options: FRUITS } },
    ]));
    expect(await screen.findByRole("checkbox", { name: "Bananas" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_m: ["Bananas"] });
  });

  it("starts a yes or no answer from a prefill of Yes and sends it as yes", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([{ id: "q_y", type: "yes_no", label: "Bringing a plus one", prefill: "Yes" }]));
    expect(await screen.findByRole("radio", { name: "Yes" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_y: "yes" });
  });

  it("starts a dropdown with its matching option picked", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([
      { id: "q_d", type: "dropdown", label: "Favorite fruit", prefill: "Cherries", config: { options: FRUITS } },
    ]));
    expect(await screen.findByRole("button", { name: "Favorite fruit" })).toHaveTextContent("Cherries");
  });

  it("starts a respond-again answer from the question's prefill, not blank", async () => {
    seedResponses([{ id: "r_1", edit_token: "tok-one", at: 1727000000000, answers: { q_2: "Mia" } }]);
    vi.stubGlobal("fetch", sendOk());
    renderResponder({
      ...formWith([{ id: "q_2", type: "short_text", label: "Your name", prefill: "Ben" }]),
      settings: { ...FORM.settings, allowRefill: true },
    });
    fireEvent.click(await screen.findByRole("button", { name: /Send another response/i }));
    expect(await screen.findByRole("textbox", { name: "Your name" })).toHaveValue("Ben");
  });

  it("shows choice options in a random order drawn once, and sends the option text", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_f", type: "choice", label: "Favorite fruit", config: { options: FRUITS, shuffle: true } },
    ]));
    const pills = await screen.findAllByRole("radio");
    expect(pills.map((pill) => pill.textContent)).toEqual(FRUITS_SHUFFLED);
    fireEvent.click(screen.getByRole("radio", { name: "Cherries" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_f: "Cherries" });
  });

  it("shuffles multi choice options and sends the picked option texts", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_m", type: "multi_choice", label: "Bringing", config: { options: FRUITS, shuffle: true } },
    ]));
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => box.textContent)).toEqual(FRUITS_SHUFFLED);
    fireEvent.click(screen.getByRole("checkbox", { name: "Cherries" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Apples" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_m: ["Cherries", "Apples"] });
  });

  it("shuffles dropdown options and sends the picked option text", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_d", type: "dropdown", label: "Favorite fruit", config: { options: FRUITS, shuffle: true } },
    ]));
    fireEvent.click(await screen.findByRole("button", { name: "Favorite fruit" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(FRUITS_SHUFFLED);
    fireEvent.click(screen.getByRole("option", { name: "Cherries" }));
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_d: "Cherries" });
  });

  it("shuffles ranking options in the starting order", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([
      { id: "q_rk", type: "ranking", label: "Rank the fruit", config: { options: FRUITS, shuffle: true } },
    ]));
    const items = await screen.findAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Bananas");
    expect(items[1]).toHaveTextContent("Cherries");
    expect(items[2]).toHaveTextContent("Apples");
  });

  it("keeps one shuffled order while the page is open, and draws again on a new visit", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0);
    const form = formWith([
      { id: "q_f", type: "choice", label: "Favorite fruit", config: { options: FRUITS, shuffle: true } },
    ]);
    const wrap = (current) => (
      <MemoryRouter initialEntries={["/s/tok"]}>
        <FormResponder token="tok" form={current} />
      </MemoryRouter>
    );
    const view = render(wrap(form));
    expect((await screen.findAllByRole("radio")).map((pill) => pill.textContent)).toEqual(FRUITS_SHUFFLED);
    randomSpy.mockReturnValue(0.9);
    view.rerender(wrap({ ...form }));
    expect(screen.getAllByRole("radio").map((pill) => pill.textContent)).toEqual(FRUITS_SHUFFLED);
    view.unmount();
    // A fresh visit draws again. With Math.random at 0.9, Fisher-Yates leaves FRUITS as declared.
    render(wrap(form));
    expect((await screen.findAllByRole("radio")).map((pill) => pill.textContent)).toEqual(FRUITS);
  });

  it("keeps the declared option order when shuffle is off", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formWith([{ id: "q_f", type: "choice", label: "Favorite fruit", config: { options: FRUITS } }]));
    const pills = await screen.findAllByRole("radio");
    expect(pills.map((pill) => pill.textContent)).toEqual(FRUITS);
  });

  it("never shows a uuid or auto number question or sends an answer for it", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(formWith([
      { id: "q_u", type: "uuid", label: "Reference code", prefill: "ABC" },
      { id: "q_a", type: "auto_id", label: "Ticket number", prefill: "7" },
      { id: "q_2", type: "short_text", label: "Your name" },
    ]));
    const name = await screen.findByRole("textbox", { name: "Your name" });
    expect(screen.queryByText("Reference code")).toBeNull();
    expect(screen.queryByText("Ticket number")).toBeNull();
    fireEvent.change(name, { target: { value: "Mia" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_2: "Mia" });
  });
});

/**
 * A fake localStorage the page reads through window.localStorage. `data` is the
 * backing map; `restore` puts the test setup's own storage back.
 */
function installFakeStorage() {
  const data = new Map();
  const fake = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => data.clear(),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
  const original = Object.getOwnPropertyDescriptor(window, "localStorage");
  Object.defineProperty(window, "localStorage", { configurable: true, get: () => fake });
  return {
    data,
    restore() {
      if (original) Object.defineProperty(window, "localStorage", original);
    },
  };
}

const PREFILLED_NAME = [{ id: "q_2", type: "short_text", label: "Your name", prefill: "Ben" }];

/** The form with one name question carrying a prefill, and the given settings. */
function prefilledForm(settings) {
  return { ...FORM, questions: PREFILLED_NAME, settings: { ...FORM.settings, ...settings } };
}

describe("FormResponder unfinished answers", () => {
  let storage;

  beforeEach(() => {
    storage = installFakeStorage();
    vi.stubGlobal("fetch", sendOk());
  });

  afterEach(() => {
    storage.restore();
    vi.unstubAllGlobals();
  });

  it("starts from the question's prefill, then the link, then the saved draft", async () => {
    const key = draftKey("tok", formFingerprint(PREFILLED_NAME));

    const first = renderResponder(prefilledForm({ prefillFromUrl: false, autoSave: false }), "/s/tok?q_2=Mia");
    expect(await screen.findByRole("textbox")).toHaveValue("Ben");
    first.unmount();

    const second = renderResponder(prefilledForm({ prefillFromUrl: true, autoSave: false }), "/s/tok?q_2=Mia");
    expect(await screen.findByRole("textbox")).toHaveValue("Mia");
    second.unmount();

    saveDraft(key, { answers: { q_2: "Ada" }, pageIndex: 0, questions: PREFILLED_NAME });
    renderResponder(prefilledForm({ prefillFromUrl: true, autoSave: true }), "/s/tok?q_2=Mia");
    expect(await screen.findByRole("textbox")).toHaveValue("Ada");
  });

  it("ignores a saved draft when autosave is off, and keeps the link prefill", async () => {
    const key = draftKey("tok", formFingerprint(PREFILLED_NAME));
    saveDraft(key, { answers: { q_2: "Ada" }, pageIndex: 0, questions: PREFILLED_NAME });
    renderResponder(prefilledForm({ prefillFromUrl: true, autoSave: false }), "/s/tok?q_2=Mia");
    expect(await screen.findByRole("textbox")).toHaveValue("Mia");
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("shows Start over for a restored draft, and Start over clears the draft and resets the answers", async () => {
    const key = draftKey("tok", formFingerprint(PREFILLED_NAME));
    saveDraft(key, { answers: { q_2: "Ada" }, pageIndex: 0, questions: PREFILLED_NAME });
    renderResponder(prefilledForm({ prefillFromUrl: false, autoSave: true }));
    expect(await screen.findByRole("textbox")).toHaveValue("Ada");

    fireEvent.click(screen.getByRole("button", { name: "Start over" }));

    expect(await screen.findByDisplayValue("Ben")).toBeInTheDocument();
    expect(loadDraft(key)).toBeNull();
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("offers no Start over on a fresh visit with no draft", async () => {
    renderResponder(prefilledForm({ prefillFromUrl: false, autoSave: true }));
    expect(await screen.findByRole("textbox")).toHaveValue("Ben");
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });

  it("writes no draft and shows no saved pill until the person changes an answer", async () => {
    const key = draftKey("tok", formFingerprint(PREFILLED_NAME));
    renderResponder(prefilledForm({ prefillFromUrl: false, autoSave: true }));
    expect(await screen.findByRole("textbox")).toHaveValue("Ben");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(loadDraft(key)).toBeNull();
    expect(screen.queryByText("Draft saved on this device")).toBeNull();
  });

  it("shows the saved pill in a polite live region after a save, then hides it", async () => {
    const key = draftKey("tok", formFingerprint(NAME_ONLY.questions));
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: true } });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Sam" } });

    const pill = await screen.findByText("Draft saved on this device");
    expect(pill.closest('[aria-live="polite"]')).not.toBeNull();
    expect(loadDraft(key)?.answers).toEqual({ q_2: "Sam" });

    await waitFor(() => expect(screen.queryByText("Draft saved on this device")).toBeNull());
  });

  it("clears the restored draft once the response is sent", async () => {
    const key = draftKey("tok", formFingerprint(NAME_ONLY.questions));
    saveDraft(key, { answers: { q_2: "Ada" }, pageIndex: 0, questions: NAME_ONLY.questions });
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: true } });
    expect(await screen.findByRole("textbox")).toHaveValue("Ada");
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(loadDraft(key)).toBeNull();
  });

  it("keeps the form working, with no saved pill, when browser storage throws", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("storage blocked");
      },
    });
    renderResponder({ ...NAME_ONLY, settings: { ...FORM.settings, autoSave: true } });
    const box = await screen.findByRole("textbox");
    fireEvent.change(box, { target: { value: "Sam" } });
    expect(box).toHaveValue("Sam");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(screen.queryByText("Draft saved on this device")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
  });
});

/**
 * A form with the given questions and variables, otherwise the shared FORM settings.
 * @param {any[]} questions
 * @param {any[]} [variables]
 * @returns {any}
 */
function formulaForm(questions, variables = []) {
  return { ...FORM, questions, variables };
}

describe("FormResponder formulas", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a total in a text block that updates live as the answers change", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(
      formulaForm(
        [
          { id: "q_amt", type: "number", label: "Amount" },
          { id: "t_total", type: "text", label: "Total so far: {{total}}" },
        ],
        [{ id: "v_total", name: "total", expression: "{q_amt} * 2" }],
      ),
    );
    expect(await screen.findByText("Total so far: 0")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "5" } });
    expect(await screen.findByText("Total so far: 10")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "7.5" } });
    expect(await screen.findByText("Total so far: 15")).toBeInTheDocument();
  });

  it("fills {{name}} in section titles, section descriptions, headings and help text", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(
      formulaForm(
        [
          { id: "s_1", type: "section", label: "Part {{who}}", help: "About {{who}}" },
          { id: "h_1", type: "heading", label: "Hello {{who}}" },
          { id: "q_name", type: "short_text", label: "Your name", help: "Name is {{who}}" },
        ],
        [{ id: "v_who", name: "who", expression: "concat({q_name})" }],
      ),
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Your name" }), { target: { value: "Sam" } });
    expect(await screen.findByText("Part Sam")).toBeInTheDocument();
    expect(screen.getByText("About Sam")).toBeInTheDocument();
    expect(screen.getByText("Hello Sam")).toBeInTheDocument();
    expect(screen.getByText("Name is Sam")).toBeInTheDocument();
  });

  it("never sends a variable as an answer, only the questions the person answered", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(
      formulaForm(
        [
          { id: "q_amt", type: "number", label: "Amount" },
          { id: "t_total", type: "text", label: "Total so far: {{total}}" },
        ],
        [{ id: "v_total", name: "total", expression: "{q_amt} * 2" }],
      ),
    );
    fireEvent.change(await screen.findByLabelText("Amount"), { target: { value: "5" } });
    expect(await screen.findByText("Total so far: 10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_amt: 5 });
  });

  it("starts a question from a formula prefill, using the variables, and sends that value", async () => {
    const fetchMock = sendOk();
    vi.stubGlobal("fetch", fetchMock);
    renderResponder(
      formulaForm(
        [{ id: "q_n", type: "number", label: "Guests", prefill: "={v_base} + 5" }],
        [{ id: "v_base", name: "base", expression: "10" }],
      ),
    );
    expect(await screen.findByLabelText("Guests")).toHaveValue(15);
    fireEvent.click(screen.getByRole("button", { name: /Submit/i }));
    await screen.findByText(/Response submitted/i);
    expect(lastPost(fetchMock).answers).toEqual({ q_n: 15 });
  });

  it("starts a question empty when its formula prefill does not parse", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formulaForm([{ id: "q_2", type: "short_text", label: "Your name", prefill: "=2 +" }]));
    expect(await screen.findByRole("textbox", { name: "Your name" })).toHaveValue("");
  });

  it("turns a number formula result into text on a text question", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(formulaForm([{ id: "q_t", type: "short_text", label: "Code", prefill: "=2 + 3" }]));
    expect(await screen.findByRole("textbox", { name: "Code" })).toHaveValue("5");
  });

  it("ignores a formula result that is not one of a choice question's options", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(
      formulaForm([{ id: "q_c", type: "choice", label: "Pick", config: { options: ["A", "B"] }, prefill: "=7" }]),
    );
    expect(await screen.findByText("Pick")).toBeInTheDocument();
    expect(screen.getAllByRole("radio").every((r) => !(/** @type {HTMLInputElement} */ (r).checked))).toBe(true);
  });

  it("does not break when a variable entry is null or has no id", async () => {
    vi.stubGlobal("fetch", sendOk());
    renderResponder(
      formulaForm(
        [{ id: "q_amt", type: "number", label: "Amount" }],
        [null, { name: "no id", expression: "1" }, { id: "v_ok", name: "ok", expression: "2" }],
      ),
    );
    expect(await screen.findByLabelText("Amount")).toBeInTheDocument();
  });
});

describe("FormResponder layout and file rules", () => {
  it("puts half-width questions on a shared row and full-width ones on their own", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    renderResponder({
      ...FORM,
      questions: [
        { id: "q_a", type: "short_text", label: "First name", width: "half" },
        { id: "q_b", type: "short_text", label: "Last name", width: "half" },
        { id: "q_c", type: "short_text", label: "Street" },
      ],
    });
    const cell = async (label) => (await screen.findByText(label)).closest(".col-span-1, .col-span-full");
    expect((await cell("First name"))?.className).toContain("col-span-1");
    expect((await cell("Last name"))?.className).toContain("col-span-1");
    expect((await cell("Street"))?.className).toContain("col-span-full");
  });

  it("limits a single file question to the type and size set in the builder", async () => {
    const fetchMock = vi.fn(async (url) =>
      String(url).endsWith("/respond-file") ? okJson({ ok: true, name: "0123456789abcdef.png" }) : okJson({}));
    vi.stubGlobal("fetch", fetchMock);
    renderResponder({
      ...FORM,
      questions: [{ id: "q_f", type: "file", label: "Receipt", config: { allowedFiles: "images", maxFileMb: 1 } }],
    });
    await screen.findByText("Receipt");
    const input = document.querySelector('input[type="file"]');
    expect(input?.getAttribute("accept")).toContain("image/png");
    expect(input?.getAttribute("accept")).not.toContain("pdf");

    fireEvent.change(input, { target: { files: [new File(["%PDF-1.1"], "scan.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText(/Attach a photo \(JPG, PNG, GIF, or WebP\)\.$/)).toBeInTheDocument();

    const big = new File(["x"], "big.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 2 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByText(/over 1 MB/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/respond-file"))).toBe(false);

    fireEvent.change(input, { target: { files: [new File(["png"], "ok.png", { type: "image/png" })] } });
    await screen.findByText(/Attached:/);
  });

  it("accepts photos and PDFs for a multi file question left on both", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okJson({})));
    renderResponder({
      ...FORM,
      questions: [{ id: "q_m", type: "multi_file", label: "Scans", config: { allowedFiles: "both" } }],
    });
    await screen.findByText("Scans");
    const accept = screen.getByTestId("multi-file-input").getAttribute("accept");
    expect(accept).toContain("application/pdf");
    expect(accept).toContain("image/png");
  });
});
