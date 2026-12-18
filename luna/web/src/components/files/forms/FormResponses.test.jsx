import { describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import FormResponses from "./FormResponses.jsx";
import { FileSourceProvider, driveSource, shareSource } from "../../../lib/fileSource.jsx";

const QUESTIONS = [
  {
    id: "q_c",
    type: "choice",
    label: "Coming?",
    config: { options: ["Yes", "No"] },
  },
  { id: "q_n", type: "number", label: "Guests" },
  { id: "q_t", type: "short_text", label: "Name" },
];

const SUMMARY = {
  total: 4,
  questions: [
    {
      id: "q_c",
      answered: 4,
      values: [{ value: "Yes", count: 3 }, { value: "No", count: 1 }],
    },
    {
      id: "q_n",
      answered: 4,
      values: [{ value: 10, count: 2 }, { value: "15", count: 2 }],
    },
    // Text values stay out of the card; the count is all the card shows.
    { id: "q_t", answered: 4, values: [{ value: "A long answer nobody should see here", count: 1 }] },
  ],
};

const RESPONSES = [
  { id: "r1", at: 1727000000, answers: { q_c: "Yes", q_n: 10, q_t: "Ada" } },
];

/** @param {{ withToaster?: boolean, [key: string]: any }} [options] */
async function renderResponses({ withToaster = false, ...props } = {}) {
  const view = render(
    <ToastProvider>
      {withToaster ? <Toaster /> : null}
      <FormResponses
        driveId="d1"
        formPath="forms/rsvp.lunaform"
        questions={QUESTIONS}
        responses={RESPONSES}
        total={1}
        offset={0}
        pageSize={100}
        nextOffset={null}
        summary={SUMMARY}
        {...props}
      />
    </ToastProvider>,
  );
  // The tab opens in two commits: the table rows and the summaries join one
  // painted frame after the first commit.
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });
  return view;
}

describe("FormResponses", () => {
  it("pages through responses and shows the range out of the full total", async () => {
    const onPageChange = vi.fn();
    await renderResponses({
      total: 250,
      offset: 0,
      nextOffset: 100,
      onPageChange,
    });

    expect(screen.getByText("250 responses")).toBeInTheDocument();
    expect(screen.getByText("Showing 1–1 of 250")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Previous page/ })[0]).toBeDisabled();

    fireEvent.click(screen.getAllByRole("button", { name: /Next page/ })[0]);
    expect(onPageChange).toHaveBeenCalledWith(100);

    cleanup();
    onPageChange.mockClear();
    await renderResponses({
      total: 250,
      offset: 100,
      nextOffset: 200,
      onPageChange,
    });
    fireEvent.click(screen.getAllByRole("button", { name: /Previous page/ })[0]);
    expect(onPageChange).toHaveBeenCalledWith(0);
  });

  it("counts checkbox and switch answers in the Yes and No rows, with no stray rows", async () => {
    const questions = [
      { id: "q_a", type: "agree", label: "Accept terms" },
      { id: "q_s", type: "toggle", label: "Newsletter" },
    ];
    const summary = {
      total: 3,
      questions: [
        { id: "q_a", answered: 3, values: [{ value: true, count: 2 }, { value: false, count: 1 }] },
        { id: "q_s", answered: 1, values: [{ value: true, count: 1 }] },
      ],
    };
    await renderResponses({ questions, summary, responses: [], total: 3 });
    expect(screen.getByText("2 · 67%")).toBeInTheDocument();
    expect(screen.getByText("1 · 33%")).toBeInTheDocument();
    expect(screen.getByText("1 · 100%")).toBeInTheDocument();
    expect(screen.getAllByText("Yes")).toHaveLength(2);
    expect(screen.getAllByText("No")).toHaveLength(2);
    expect(screen.queryByText("Checked")).toBeNull();
    expect(screen.queryByText("Not checked")).toBeNull();
    expect(screen.queryByText("On")).toBeNull();
    expect(screen.queryByText("Off")).toBeNull();
  });

  it("renders choice bars, number totals, and text counts from the summary", async () => {
    await renderResponses();

    expect(screen.getByText("3 · 75%")).toBeInTheDocument();
    expect(screen.getByText("1 · 25%")).toBeInTheDocument();
    // Number answers draw the shared stats rows: total, average, lowest, highest, middle.
    const total = screen.getByText("Total").closest("div");
    expect(within(total).getByText("50")).toBeInTheDocument();
    const average = screen.getByText("Average").closest("div");
    expect(within(average).getByText("12.5")).toBeInTheDocument();
    const middle = screen.getByText("Middle value").closest("div");
    expect(within(middle).getByText("12.5")).toBeInTheDocument();
    expect(screen.getAllByText("4 answered")).toHaveLength(3);
    expect(screen.getByText(/Answers are in the table below/)).toBeInTheDocument();
    // Thousands of text answers would be a wall; the card keeps the count.
    expect(screen.queryByText("A long answer nobody should see here")).toBeNull();
  });

  it("draws a ranking from the position totals lunad folded", async () => {
    const questions = [
      { id: "q_r", type: "ranking", label: "Order", config: { options: ["a", "b"] } },
    ];
    const summary = {
      total: 3,
      questions: [
        {
          id: "q_r",
          answered: 3,
          values: [],
          ranking: {
            rows: [
              { label: "a", total: 5, count: 3 },
              { label: "b", total: 4, count: 3 },
            ],
          },
        },
      ],
    };
    await renderResponses({ questions, summary, responses: [], total: 3 });
    // b has the lower average (1.33), so it ranks first.
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("b");
    expect(items[0]).toHaveTextContent("average position 1.33");
    expect(items[1]).toHaveTextContent("average position 1.67");
  });

  it("draws a rating summary with its average and a bar per point", async () => {
    const questions = [{ id: "q_s", type: "rating", label: "Overall" }];
    const summary = {
      total: 3,
      questions: [
        {
          id: "q_s",
          answered: 3,
          // Four and four and five: an average of 4.33 over three answers.
          values: [{ value: 4, count: 2 }, { value: 5, count: 1 }],
        },
      ],
    };
    await renderResponses({ questions, summary, responses: [], total: 3 });

    expect(screen.getByTestId("rating-average")).toHaveTextContent("4.33");
    expect(screen.getByText("average from 3 answers")).toBeInTheDocument();
    // Every point on the default 1 to 5 scale keeps its row, even the empty ones.
    expect(screen.getAllByText("0 · 0%")).toHaveLength(3);
    expect(screen.getByText("2 · 67%")).toBeInTheDocument();
    expect(screen.getByText("1 · 33%")).toBeInTheDocument();
  });

  it("draws a matrix as a table with one cell per row and column", async () => {
    const questions = [{ id: "q_m", type: "matrix", label: "Meals", config: { rows: ["Pasta"], columns: ["Good", "Bad"] } }];
    const summary = {
      total: 4,
      questions: [
        {
          id: "q_m",
          answered: 4,
          values: [],
          matrix: { rows: ["Pasta"], columns: ["Good", "Bad"], counts: [[3, 1]] },
        },
      ],
    };
    await renderResponses({ questions, summary, responses: [], total: 4 });

    expect(screen.getByRole("rowheader", { name: "Pasta" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "3" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "1" })).toBeInTheDocument();
  });

  it("opens a file answer through the file route from the detail view", async () => {
    const questions = [{ id: "q_f", type: "file", label: "Photo" }];
    await renderResponses({
      questions,
      responses: [{ id: "r1", at: 1727000000, answers: { q_f: "a.png" } }],
      summary: { total: 1, questions: [] },
      total: 1,
    });

    fireEvent.click(screen.getByRole("button", { name: /View response sent/ }));
    const dialog = await screen.findByRole("dialog");
    const link = within(dialog).getByRole("link", { name: "Open the attached file" });
    expect(link).toHaveAttribute("href", expect.stringContaining("a.png"));
  });

  it("leaves headings and sections out of the columns and summaries", async () => {
    const questions = [
      { id: "q_h", type: "heading", label: "Welcome heading" },
      { id: "q_s", type: "section", label: "About you section" },
      { id: "q_t", type: "short_text", label: "Name" },
    ];
    const summary = {
      total: 1,
      questions: [{ id: "q_t", answered: 1, values: [{ value: "Ada", count: 1 }] }],
    };

    await renderResponses({
      questions,
      summary,
      responses: [{ id: "r1", at: 1727000000, answers: { q_t: "Ada" } }],
      total: 1,
    });

    expect(screen.queryByText("Welcome heading")).toBeNull();
    expect(screen.queryByText("About you section")).toBeNull();
    // One answer column (Name) plus the Sent and Open columns.
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(3);
    expect(within(table).getByRole("columnheader", { name: "Name" })).toBeInTheDocument();
    expect(within(table).getByText("Ada")).toBeInTheDocument();
    // The summary cards show only the text question.
    expect(screen.getAllByText("1 answered")).toHaveLength(1);
  });

  it("keeps password answers readable in the browser CSV but masks them on screen", async () => {
    const created = [];
    const original = URL.createObjectURL;
    URL.createObjectURL = (blob) => {
      created.push(blob);
      return "blob:test";
    };
    URL.revokeObjectURL = URL.revokeObjectURL || (() => {});
    try {
      const source = { ...driveSource, formExportUrl: undefined };
      render(
        <ToastProvider>
          <FileSourceProvider source={source}>
            <FormResponses
              driveId="d1"
              formPath="forms/rsvp.lunaform"
              questions={[{ id: "q_p", type: "password", label: "Secret" }]}
              responses={[{ id: "r1", at: 1727000000, answers: { q_p: "hunter2" } }]}
              total={1}
              offset={0}
              pageSize={100}
              nextOffset={null}
              summary={{ total: 1, questions: [] }}
            />
          </FileSourceProvider>
        </ToastProvider>,
      );
      expect(screen.queryByText("hunter2")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Download CSV/ }));
      expect(created).toHaveLength(1);
      const text = await created[0].text();
      expect(text).toContain("hunter2");
      expect(text).not.toContain("********");
    } finally {
      URL.createObjectURL = original;
    }
  });

  it("downloads CSV through the server route as a link", async () => {
    await renderResponses({ total: 3 });

    const link = screen.getByRole("link", { name: /Download CSV/ });
    expect(link).toHaveAttribute(
      "href",
      "/api/v1/forms/export?drive_id=d1&path=forms%2Frsvp.lunaform&format=csv",
    );
    expect(link).toHaveAttribute("download", "rsvp-responses.csv");
  });

  it("offers an Excel download beside CSV under a plain Download label", async () => {
    await renderResponses({ total: 3 });

    const group = screen.getByRole("group", { name: "Download" });
    expect(within(group).getByText("Download")).toBeInTheDocument();
    const excel = within(group).getByRole("link", { name: "Excel (.xlsx)" });
    expect(excel).toHaveAttribute(
      "href",
      "/api/v1/forms/export?drive_id=d1&path=forms%2Frsvp.lunaform&format=xlsx",
    );
    expect(excel).toHaveAttribute("download", "rsvp-responses.xlsx");
  });

  it("keeps the download disabled when there are no responses", async () => {
    await renderResponses({ responses: [], total: 0, summary: { total: 0, questions: [] } });

    expect(screen.getByText("No responses yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download CSV/ })).toBeDisabled();
  });

  it("uses the link-scoped export route for a guest", async () => {
    const source = shareSource({ token: "tok", kind: "folder", caps: "full" });
    render(
      <ToastProvider>
        <FileSourceProvider source={source}>
          <FormResponses
            driveId="ignored"
            formPath="rsvp.lunaform"
            questions={QUESTIONS}
            responses={RESPONSES}
            total={9}
            offset={0}
            pageSize={1}
            nextOffset={1}
            summary={SUMMARY}
          />
        </FileSourceProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole("link", { name: /Download CSV/ })).toHaveAttribute(
      "href",
      "/s/tok/export?path=rsvp.lunaform&format=csv",
    );
    expect(screen.getByRole("link", { name: "Excel (.xlsx)" })).toHaveAttribute(
      "href",
      "/s/tok/export?path=rsvp.lunaform&format=xlsx",
    );
  });

  it("falls back to the loaded page when a source has no export route", async () => {
    const source = { ...driveSource, formExportUrl: undefined };
    render(
      <ToastProvider>
        <FileSourceProvider source={source}>
          <FormResponses
            driveId="d1"
            formPath="rsvp.lunaform"
            questions={QUESTIONS}
            responses={RESPONSES}
            total={9}
            offset={0}
            pageSize={1}
            nextOffset={1}
            summary={SUMMARY}
          />
        </FileSourceProvider>
      </ToastProvider>,
    );

    // Honest about only having one page in the browser.
    expect(screen.getByRole("button", { name: /Download this page \(CSV\)/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Download CSV/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "Excel (.xlsx)" })).toBeNull();
  });
});

describe("FormResponses search and filters", () => {
  const EMPTY_PAGE = { responses: [], total: 0, next_offset: null, notice: "", revision: null };

  function tree(formAnswers, props = {}) {
    const source = { ...driveSource, formAnswers };
    return (
      <FileSourceProvider source={source}>
        <FormResponses
          driveId="d1"
          formPath="forms/rsvp.lunaform"
          questions={QUESTIONS}
          responses={RESPONSES}
          total={1}
          offset={0}
          pageSize={100}
          nextOffset={null}
          summary={SUMMARY}
          {...props}
        />
      </FileSourceProvider>
    );
  }

  function renderWithSource(formAnswers, props = {}) {
    return render(<ToastProvider>{tree(formAnswers, props)}</ToastProvider>);
  }

  it("sends a typed search to the server once typing pauses", async () => {
    const formAnswers = vi.fn().mockResolvedValue(EMPTY_PAGE);
    renderWithSource(formAnswers);

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
    // The search waits out the typing pause before it asks the server.
    expect(formAnswers).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(formAnswers).toHaveBeenCalledWith(
        "d1",
        "forms/rsvp.lunaform",
        expect.objectContaining({ q: "Ada", offset: 0 }),
      ),
    );
    expect(await screen.findByText("No answers match.")).toBeInTheDocument();
  });

  it("refetches a filtered list when the builder bumps its refresh round", async () => {
    const formAnswers = vi.fn().mockResolvedValue(EMPTY_PAGE);
    const view = renderWithSource(formAnswers);

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
    await waitFor(() => expect(formAnswers).toHaveBeenCalledTimes(1));

    view.rerender(<ToastProvider>{tree(formAnswers, { refreshRound: 1 })}</ToastProvider>);
    await waitFor(() => expect(formAnswers).toHaveBeenCalledTimes(2));
  });

  it("clears the filters from the empty state and shows the table again", async () => {
    const formAnswers = vi.fn().mockResolvedValue(EMPTY_PAGE);
    renderWithSource(formAnswers);

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Nobody" } });
    fireEvent.click(await screen.findByRole("button", { name: "Clear filters" }));

    expect(screen.queryByText("No answers match.")).toBeNull();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByLabelText("Search answers")).toHaveValue("");
  });

  it("shows the filtered total beside the unfiltered total", async () => {
    const formAnswers = vi.fn().mockResolvedValue({
      responses: RESPONSES,
      total: 2,
      next_offset: null,
      notice: "",
      revision: null,
    });
    renderWithSource(formAnswers, { total: 5 });

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
    expect(await screen.findByText("Showing 2 of 5")).toBeInTheDocument();
  });

  it("sends a question filter with its operator and answer text", async () => {
    const formAnswers = vi.fn().mockResolvedValue(EMPTY_PAGE);
    renderWithSource(formAnswers);

    fireEvent.click(screen.getByRole("button", { name: /Add filter/ }));
    fireEvent.change(screen.getByLabelText("Question to filter"), { target: { value: "q_c" } });
    fireEvent.change(screen.getByLabelText("Answer to match"), { target: { value: "Yes" } });

    await waitFor(() =>
      expect(formAnswers).toHaveBeenCalledWith(
        "d1",
        "forms/rsvp.lunaform",
        expect.objectContaining({
          filters: [{ questionId: "q_c", op: "contains", text: "Yes" }],
          offset: 0,
        }),
      ),
    );
  });
  it("shows a busy state, not stale rows, while a new search loads", async () => {
    /** @type {(page: object) => void} */
    let release = () => {};
    const formAnswers = vi.fn(
      () => new Promise((resolve) => {
        release = resolve;
      }),
    );
    renderWithSource(formAnswers, { total: 5 });

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
    expect(await screen.findByRole("status", { name: "Searching answers" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText("No answers match.")).toBeNull();

    // Wait until the debounced search has actually asked the source, so
    // `release` is the search request's resolver and not the initial load's.
    await waitFor(() =>
      expect(formAnswers).toHaveBeenCalledWith(
        "d1",
        "forms/rsvp.lunaform",
        expect.objectContaining({ q: "Ada" }),
      ),
    );

    // Resolve inside act() so the search result flushes deterministically;
    // a bare release leaves the render to findByRole polling, which under
    // machine load can starve past the shared wait timeout.
    await act(async () => {
      release({ responses: RESPONSES, total: 1, next_offset: null, notice: "", revision: null });
    });
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  it("downloads only the applied search", async () => {
    const formAnswers = vi.fn().mockResolvedValue({
      responses: RESPONSES,
      total: 1,
      next_offset: null,
      notice: "",
      revision: null,
    });
    renderWithSource(formAnswers, { total: 5 });

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
    const link = await screen.findByRole("link", { name: /Download matching answers/ });
    expect(link.getAttribute("href")).toContain("q=Ada");
  });

  it("clicks the Excel item during a search and requests the xlsx export with the same search", async () => {
    const formAnswers = vi.fn().mockResolvedValue({
      responses: RESPONSES,
      total: 1,
      next_offset: null,
      notice: "",
      revision: null,
    });
    const formExportUrl = vi.fn(driveSource.formExportUrl);
    const source = { ...driveSource, formAnswers, formExportUrl };
    // jsdom cannot follow a download link; stop the navigation so the test can read the request.
    const stopNavigation = (event) => event.preventDefault();
    document.addEventListener("click", stopNavigation);
    try {
      render(
        <ToastProvider>
          <FileSourceProvider source={source}>
            <FormResponses
              driveId="d1"
              formPath="forms/rsvp.lunaform"
              questions={QUESTIONS}
              responses={RESPONSES}
              total={5}
              offset={0}
              pageSize={100}
              nextOffset={null}
              summary={SUMMARY}
            />
          </FileSourceProvider>
        </ToastProvider>,
      );

      fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "Ada" } });
      expect(await screen.findByText("Download what you see")).toBeInTheDocument();
      const excel = await screen.findByRole("link", { name: "Excel (.xlsx)" });
      fireEvent.click(excel);

      expect(formExportUrl).toHaveBeenLastCalledWith(
        "d1",
        "forms/rsvp.lunaform",
        expect.objectContaining({ q: "Ada", format: "xlsx" }),
      );
      expect(excel).toHaveAttribute("href", expect.stringContaining("format=xlsx"));
      expect(excel).toHaveAttribute("href", expect.stringContaining("q=Ada"));
      expect(excel).toHaveAttribute("download", "rsvp-responses.xlsx");
    } finally {
      document.removeEventListener("click", stopNavigation);
    }
  });

  it("deletes the ticked responses in one request", async () => {
    const deleteMany = vi.fn().mockResolvedValue({});
    await renderResponses({ canDelete: true, onDeleteResponses: deleteMany });

    fireEvent.click(screen.getByLabelText(/Select response sent/));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Delete selected/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteMany).toHaveBeenCalledWith(["r1"]));
  });
});

describe("FormResponses selection, bulk delete and detail", () => {
  const TWO = [
    { id: "r1", at: 1727000000, answers: { q_c: "Yes", q_n: 10, q_t: "Ada" } },
    { id: "r2", at: 1727000100, answers: { q_c: "No", q_n: 4, q_t: "Grace" } },
  ];
  const SELECT_ALL = "Select all answers on this page";

  it("ticks every loaded row from the header checkbox and clears them again", async () => {
    await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponses: vi.fn() });

    fireEvent.click(screen.getByLabelText(SELECT_ALL));
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(SELECT_ALL));
    expect(screen.queryByText("2 selected")).toBeNull();
  });

  it("ticking a row does not open the detail view", async () => {
    await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponses: vi.fn() });

    fireEvent.click(screen.getAllByLabelText(/Select response sent/)[0]);
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("bulk deletes the ticked answers after one confirm and removes their rows", async () => {
    const deleteMany = vi.fn().mockResolvedValue({});
    await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponses: deleteMany, withToaster: true });

    fireEvent.click(screen.getByLabelText(SELECT_ALL));
    fireEvent.click(screen.getByRole("button", { name: /Delete selected/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 responses?")).toBeInTheDocument();
    expect(within(dialog).getByText(/You can't undo this/)).toBeInTheDocument();
    expect(within(dialog).getByText(/results and the CSV/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteMany).toHaveBeenCalledWith(["r1", "r2"]));
    await waitFor(() => expect(screen.queryByRole("button", { name: /View response sent/ })).toBeNull());
    expect(await screen.findByText("2 responses deleted")).toBeInTheDocument();
  });

  it("uses the server's deleted count when some ids were already gone", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ deleted: 1 });
    await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponses: deleteMany, withToaster: true });

    fireEvent.click(screen.getByLabelText(SELECT_ALL));
    fireEvent.click(screen.getByRole("button", { name: /Delete selected/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("Response deleted")).toBeInTheDocument();
  });

  it("opens the detail when a row is clicked and walks previous and next across the loaded rows", async () => {
    await renderResponses({ responses: TWO, total: 2 });

    fireEvent.click(within(screen.getByRole("table")).getByText("Ada"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("1 of 2")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Previous answer" })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Next answer" }));
    expect(within(dialog).getByText("2 of 2")).toBeInTheDocument();
    expect(within(dialog).getByText("Grace")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Next answer" })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Previous answer" }));
    expect(within(dialog).getByText("1 of 2")).toBeInTheDocument();
  });

  it("deletes one answer from the detail view through the confirm prompt", async () => {
    const deleteOne = vi.fn().mockResolvedValue({});
    await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponse: deleteOne });

    fireEvent.click(within(screen.getByRole("table")).getByText("Grace"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete this response" }));
    expect(await screen.findByText("Delete this response?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteOne).toHaveBeenCalledWith("r2"));
    await waitFor(() =>
      expect(within(screen.getByRole("table")).queryByText("Grace")).toBeNull(),
    );
  });

  it("hides selection and delete controls for read-only access", async () => {
    await renderResponses({
      responses: TWO,
      total: 2,
      canDelete: false,
      onDeleteResponses: vi.fn(),
      onDeleteResponse: vi.fn(),
    });

    expect(screen.queryByLabelText(SELECT_ALL)).toBeNull();
    expect(screen.queryByLabelText(/Select response sent/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete selected/ })).toBeNull();

    fireEvent.click(within(screen.getByRole("table")).getByText("Ada"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Delete this response" })).toBeNull();
  });
});

describe("FormResponses bulk delete prompt and filtered paging", () => {
  const TWO = [
    { id: "r1", at: 1727000000, answers: { q_c: "Yes", q_n: 10, q_t: "Ada" } },
    { id: "r2", at: 1727000100, answers: { q_c: "No", q_n: 4, q_t: "Grace" } },
  ];

  it("keeps the ids in the bulk prompt when the page's ticks are cleared underneath it", async () => {
    const deleteMany = vi.fn().mockResolvedValue({});
    const view = await renderResponses({ responses: TWO, total: 2, canDelete: true, onDeleteResponses: deleteMany });

    fireEvent.click(screen.getByLabelText("Select all answers on this page"));
    fireEvent.click(screen.getByRole("button", { name: /Delete selected/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Delete 2 responses?")).toBeInTheDocument();

    // A new page offset clears the ticks while the prompt is open.
    view.rerender(
      <ToastProvider>
        <FormResponses
          driveId="d1"
          formPath="forms/rsvp.lunaform"
          questions={QUESTIONS}
          responses={TWO}
          total={2}
          offset={100}
          pageSize={100}
          nextOffset={null}
          summary={SUMMARY}
          canDelete
          onDeleteResponses={deleteMany}
        />
      </ToastProvider>,
    );
    expect(screen.queryByText("2 selected")).toBeNull();
    const still = screen.getByRole("dialog");
    expect(within(still).getByText("Delete 2 responses?")).toBeInTheDocument();
    fireEvent.click(within(still).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteMany).toHaveBeenCalledWith(["r1", "r2"]));
  });

  it("steps a filtered list back when its page comes back empty but matches remain", async () => {
    const formAnswers = vi.fn(async (_drive, _path, opts) =>
      opts.offset >= 1
        ? { responses: [], total: 1, next_offset: null, notice: "", revision: null }
        : { responses: TWO.slice(0, 1), total: 2, next_offset: 1, notice: "", revision: null },
    );
    const source = { ...driveSource, formAnswers };
    render(
      <ToastProvider>
        <FileSourceProvider source={source}>
          <FormResponses
            driveId="d1"
            formPath="forms/rsvp.lunaform"
            questions={QUESTIONS}
            responses={TWO}
            total={2}
            offset={0}
            pageSize={1}
            nextOffset={null}
            summary={SUMMARY}
          />
        </FileSourceProvider>
      </ToastProvider>,
    );

    fireEvent.change(screen.getByLabelText("Search answers"), { target: { value: "a" } });
    await waitFor(() => expect(formAnswers).toHaveBeenCalled());
    const next = (await screen.findAllByRole("button", { name: /Next page/ }))[0];
    await waitFor(() => expect(next).not.toBeDisabled());
    fireEvent.click(next);
    // Page two is empty (a delete took its last row), so the list asks for page one again.
    await waitFor(() => expect(formAnswers.mock.calls.some((c) => c[2].offset === 1)).toBe(true));
    await waitFor(() => expect(formAnswers.mock.calls.at(-1)[2].offset).toBe(0));
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });
});
