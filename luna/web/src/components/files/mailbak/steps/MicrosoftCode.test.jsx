import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import MicrosoftCode from "./MicrosoftCode.jsx";

const mocks = vi.hoisted(() => ({
  microsoftStart: vi.fn(),
  microsoftPoll: vi.fn(),
}));

vi.mock("../api.js", () => ({
  microsoftStart: mocks.microsoftStart,
  microsoftPoll: mocks.microsoftPoll,
}));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

const challenge = {
  user_code: "K7QP-M2XD",
  verify_url: "https://microsoft.com/devicelogin",
  expires_in: 900,
  interval: 1,
};

function renderCode(onValid = vi.fn()) {
  render(
    <Card>
      <MicrosoftCode file={file} onValid={onValid} />
    </Card>,
  );
  return onValid;
}

beforeEach(() => {
  mocks.microsoftStart.mockReset();
  mocks.microsoftPoll.mockReset();
});

describe("MicrosoftCode", () => {
  it("shows the code and finishes when the sign-in is approved", async () => {
    mocks.microsoftStart.mockResolvedValue(challenge);
    mocks.microsoftPoll.mockResolvedValue({ status: "done" });
    const onValid = renderCode();

    expect(await screen.findByText("K7QP-M2XD")).toBeTruthy();
    expect(screen.getByText("Waiting for you to sign in")).toBeTruthy();
    await waitFor(() => expect(onValid).toHaveBeenCalledWith(true));
    expect(screen.getByText("Signed in")).toBeTruthy();
  });

  it("opens the sign-in page from a button that names it", async () => {
    mocks.microsoftStart.mockResolvedValue(challenge);
    mocks.microsoftPoll.mockResolvedValue({ status: "waiting" });
    renderCode();

    const link = await screen.findByRole("link", { name: "Open microsoft.com/devicelogin" });
    expect(link.getAttribute("href")).toBe(challenge.verify_url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByText("Enter the code there, then sign in.")).toBeTruthy();
  });

  it("offers a new code once this one expires", async () => {
    mocks.microsoftStart.mockResolvedValue(challenge);
    mocks.microsoftPoll.mockResolvedValue({ status: "expired" });
    renderCode();

    expect(await screen.findByText("This code expired.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Get a new code" }));

    await waitFor(() => expect(mocks.microsoftStart).toHaveBeenCalledTimes(2));
  });
});
