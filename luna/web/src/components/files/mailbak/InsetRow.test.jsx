import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import InsetRow from "./InsetRow.jsx";

describe("InsetRow", () => {
  it("renders a label, its description and the value at the right", () => {
    render(
      <div className="surface-primary">
        <InsetRow label="Reached the server" description="imap.fastmail.com:993" hideDivider>
          <span>Checked</span>
        </InsetRow>
      </div>,
    );
    expect(screen.getByText("Reached the server")).toBeInTheDocument();
    expect(screen.getByText("imap.fastmail.com:993")).toBeInTheDocument();
    expect(screen.getByText("Checked")).toBeInTheDocument();
  });
});
