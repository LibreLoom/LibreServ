import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderDashboard, stubDashboardFetch } from "../test/dashboardHarness.jsx";

const NOTICE = {
  id: "n1",
  kind: "drive_repair",
  drive_id: "d1",
  drive_label: "Family photos",
  data: { outcome: "repaired" },
  created_at: 1_700_000_000,
};

/** @param {import("vitest").Mock} fetchMock */
function requestedPaths(fetchMock) {
  return fetchMock.mock.calls.map(([url]) => new URL(String(url), "http://localhost").pathname);
}

describe("Dashboard one-time notices", () => {
  it("shows a drive notice and dismisses it for this person", async () => {
    const fetchMock = stubDashboardFetch({ notices: [NOTICE] });
    renderDashboard();

    const section = await screen.findByRole("region", { name: "Notices" });
    expect(within(section).getByText("Family photos")).toBeInTheDocument();
    expect(within(section).getByText(/fixed what it found/)).toBeInTheDocument();

    await userEvent.click(within(section).getByRole("button", { name: "Dismiss" }));

    await waitFor(() =>
      expect(requestedPaths(fetchMock)).toContain("/api/v1/me/notices/n1/dismiss"),
    );
  });

  it("draws no notices card when there is nothing to say", async () => {
    stubDashboardFetch();
    renderDashboard();

    // The drives column is the last thing the page settles; by then a notice
    // card would already be on screen if there were one.
    expect(await screen.findByText("Drives")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Notices" })).not.toBeInTheDocument();
  });
});
