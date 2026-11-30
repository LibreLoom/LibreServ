import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import SummaryBody, { MatrixSummary, RankingSummary, RatingSummary, StatsSummary } from "./ResponseSummaries.jsx";

const RATING = {
  kind: "rating",
  answered: 4,
  average: 3.5,
  distribution: [{ value: 1, count: 1 }, { value: 2, count: 0 }, { value: 5, count: 3 }],
};
const NUMBER = { kind: "number", total: 30, count: 3, answered: 3, average: 10, min: 2, max: 20, median: 8 };
const MATRIX = {
  kind: "matrix",
  rows: ["Food", "Staff"],
  columns: ["Good", "Great"],
  counts: [[1, 2], [0, 3]],
  answered: 3,
};
const RANKING = {
  kind: "ranking",
  answered: 2,
  rows: [
    { label: "Tea", averagePosition: 1.5, count: 2 },
    { label: "Coffee", averagePosition: null, count: 0 },
  ],
};

describe("ResponseSummaries", () => {
  it("shows the rating average and a bar per value", () => {
    render(<RatingSummary summary={RATING} />);
    expect(screen.getByTestId("rating-average")).toHaveTextContent("3.5");
    expect(screen.getByText("average from 4 answers")).toBeInTheDocument();
    expect(screen.getByText("3 · 75%")).toBeInTheDocument();
  });

  it("shows number stats as label and value rows", () => {
    render(<StatsSummary summary={NUMBER} />);
    for (const label of ["Answers", "Total", "Average", "Lowest", "Highest", "Middle value"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByText("30")).toBeInTheDocument();
    expect(screen.getByText("20")).toBeInTheDocument();
  });

  it("shows matrix counts in a table", () => {
    render(<MatrixSummary summary={MATRIX} />);
    expect(screen.getByRole("columnheader", { name: "Great" })).toBeInTheDocument();
    expect(screen.getByRole("rowheader", { name: "Staff" })).toBeInTheDocument();
    expect(screen.getAllByRole("cell")).toHaveLength(4);
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("lists ranking options with average positions", () => {
    render(<RankingSummary summary={RANKING} />);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Tea");
    expect(screen.getByText("average position 1.5")).toBeInTheDocument();
    expect(screen.getByText("not ranked yet")).toBeInTheDocument();
  });

  it("SummaryBody picks a renderer per kind and ignores bars and list", () => {
    const { container, rerender } = render(<SummaryBody summary={RATING} />);
    expect(screen.getByTestId("rating-average")).toBeInTheDocument();
    rerender(<SummaryBody summary={NUMBER} />);
    expect(screen.getByText("Middle value")).toBeInTheDocument();
    rerender(<SummaryBody summary={MATRIX} />);
    expect(screen.getByRole("table")).toBeInTheDocument();
    rerender(<SummaryBody summary={RANKING} />);
    expect(screen.getByRole("list")).toBeInTheDocument();
    rerender(<SummaryBody summary={{ kind: "bars", rows: [] }} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<SummaryBody summary={{ kind: "list" }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
