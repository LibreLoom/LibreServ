import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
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

function renderResponses(props = {}) {
  return render(
    <ToastProvider>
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
}

describe("FormResponses", () => {
  it("pages through responses and shows the range out of the full total", () => {
    const onPageChange = vi.fn();
    renderResponses({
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
    renderResponses({
      total: 250,
      offset: 100,
      nextOffset: 200,
      onPageChange,
    });
    fireEvent.click(screen.getAllByRole("button", { name: /Previous page/ })[0]);
    expect(onPageChange).toHaveBeenCalledWith(0);
  });

  it("renders choice bars, number totals, and text counts from the summary", () => {
    renderResponses();

    expect(screen.getByText("3 · 75%")).toBeInTheDocument();
    expect(screen.getByText("1 · 25%")).toBeInTheDocument();
    expect(screen.getByText("Total 50 · average 12.5")).toBeInTheDocument();
    expect(screen.getAllByText("4 answered")).toHaveLength(3);
    expect(screen.getByText(/Answers are in the table below/)).toBeInTheDocument();
    // Thousands of text answers would be a wall; the card keeps the count.
    expect(screen.queryByText("A long answer nobody should see here")).toBeNull();
  });

  it("draws a ranking from the position totals lunad folded", () => {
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
    renderResponses({ questions, summary, responses: [], total: 3 });
    // b has the lower average (1.33), so it ranks first.
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("b");
    expect(items[0]).toHaveTextContent("average position 1.3");
    expect(items[1]).toHaveTextContent("average position 1.7");
  });

  it("leaves headings and sections out of the columns and summaries", () => {
    const questions = [
      { id: "q_h", type: "heading", label: "Welcome heading" },
      { id: "q_s", type: "section", label: "About you section" },
      { id: "q_t", type: "short_text", label: "Name" },
    ];
    const summary = {
      total: 1,
      questions: [{ id: "q_t", answered: 1, values: [{ value: "Ada", count: 1 }] }],
    };

    renderResponses({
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

  it("downloads CSV through the server route as a link", () => {
    renderResponses({ total: 3 });

    const link = screen.getByRole("link", { name: /Download CSV/ });
    expect(link).toHaveAttribute(
      "href",
      "/api/v1/forms/export?drive_id=d1&path=forms%2Frsvp.lunaform&format=csv",
    );
    expect(link).toHaveAttribute("download", "rsvp-responses.csv");
  });

  it("keeps the download disabled when there are no responses", () => {
    renderResponses({ responses: [], total: 0, summary: { total: 0, questions: [] } });

    expect(screen.getByText("No responses yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Download CSV/ })).toBeDisabled();
  });

  it("uses the link-scoped export route for a guest", () => {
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
  });

  it("falls back to the loaded page when a source has no export route", () => {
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
  });
});
