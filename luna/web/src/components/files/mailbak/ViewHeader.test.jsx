import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import ViewHeader from "./ViewHeader.jsx";

describe("ViewHeader", () => {
  it("renders the total, its one line and the actions", () => {
    render(
      <div className="surface-primary">
        <ViewHeader
          title="12.4 GB used"
          subtitle="48,212 messages and 9,730 attachments in this file"
          actions={<Button variant="outline" size="sm">Free up space</Button>}
        />
      </div>,
    );
    expect(screen.getByRole("heading", { name: "12.4 GB used" })).toBeInTheDocument();
    expect(
      screen.getByText("48,212 messages and 9,730 attachments in this file"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Free up space" })).toBeInTheDocument();
  });
});
