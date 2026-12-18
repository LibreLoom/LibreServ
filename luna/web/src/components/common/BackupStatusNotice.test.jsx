import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import BackupStatusNotice from "./BackupStatusNotice.jsx";

describe("BackupStatusNotice", () => {
  it("draws a settings path in the server error with PathTrail", () => {
    const { container } = render(
      <BackupStatusNotice
        state="failing"
        lastError="Connect this Luna in Settings -> About -> Advanced. Luna can only delete these copies through Luna Connect."
        lastOkAt={0}
      />,
    );
    const notice = screen.getByRole("status");
    expect(notice.querySelector('[data-slot="path-trail"]')).toBeInTheDocument();
    expect(container.textContent).not.toContain("->");
  });
});
