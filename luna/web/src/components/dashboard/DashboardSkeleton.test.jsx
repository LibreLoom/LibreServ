import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import DashboardSkeleton from "./DashboardSkeleton.jsx";

describe("DashboardSkeleton", () => {
  it("announces that the dashboard is loading", () => {
    render(
      <div className="surface-primary">
        <DashboardSkeleton />
      </div>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading your dashboard");
  });
});
