import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import TestStep from "./TestStep.jsx";

const mocks = vi.hoisted(() => ({ setupTest: vi.fn() }));

vi.mock("../api.js", () => ({ setupTest: mocks.setupTest }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };
const draft = {
  address: "maria@chenfamily.example",
  provider: "fastmail",
  signin: "app_password",
  password: "app-pass",
};
const answer = {
  steps: [
    { label: "Reached the server", ok: true },
    { label: "Signed in", ok: true },
    { label: "Found 9 folders", ok: true },
  ],
  folders: [{ name: "Inbox", role: "inbox", count: 12408 }],
};

function renderStep(ctx = {}, onChange = vi.fn()) {
  const onValid = vi.fn();
  const onTest = vi.fn();
  render(
    <Card>
      <TestStep
        value={draft}
        onChange={onChange}
        ctx={{ file, canWrite: true, mode: "wizard", onValid, onTest, ...ctx }}
      />
    </Card>,
  );
  return { onValid, onTest, onChange };
}

beforeEach(() => {
  mocks.setupTest.mockReset();
});

describe("TestStep", () => {
  it("runs the test on open and reports the folders it found", async () => {
    mocks.setupTest.mockResolvedValue(answer);
    const { onValid, onTest, onChange } = renderStep();

    expect(await screen.findByText("Reached the server")).toBeTruthy();
    expect(screen.getByText("Found 9 folders")).toBeTruthy();
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(true));
    expect(onTest).toHaveBeenCalledWith(answer);
    expect(onChange).toHaveBeenCalledWith({ test: answer });
  });

  it("lets an untrusted certificate be trusted and tried again", async () => {
    const refusal = Object.assign(
      new Error(
        "This server's certificate isn't from a company Luna trusts. If it is your own server, you can trust it.",
      ),
      {
        code: "certificate_not_trusted",
        status: 502,
        data: {
          steps: [
            { label: "Reached the server", ok: true },
            { label: "Certificate not trusted", ok: false },
          ],
          fingerprint: "4F:A1:9C:E2",
        },
      },
    );
    mocks.setupTest.mockRejectedValueOnce(refusal).mockResolvedValueOnce(answer);
    const { onValid } = renderStep();

    expect(await screen.findByText("Certificate not trusted")).toBeTruthy();
    expect(screen.getByText(/isn't from a company Luna trusts/)).toBeTruthy();
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(false));

    fireEvent.click(screen.getByRole("button", { name: "Trust this certificate" }));

    await waitFor(() => expect(mocks.setupTest).toHaveBeenCalledTimes(2));
    expect(mocks.setupTest).toHaveBeenLastCalledWith(
      file,
      expect.objectContaining({ trust_fingerprint: "4F:A1:9C:E2" }),
    );
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(true));
  });

  it("waits for a click in Settings", async () => {
    mocks.setupTest.mockResolvedValue(answer);
    renderStep({ mode: "settings" });

    expect(mocks.setupTest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(mocks.setupTest).toHaveBeenCalledWith(file, expect.any(Object)));
  });

  it("does not offer to trust a known provider's certificate", async () => {
    const refusal = Object.assign(
      new Error(
        "Luna could not verify this server. Check that this Luna is online and its date is right.",
      ),
      {
        code: "certificate_not_trusted",
        status: 502,
        data: {
          steps: [{ label: "Certificate not trusted", ok: false }],
          fingerprint: "4F:A1:9C:E2",
          can_trust: false,
        },
      },
    );
    mocks.setupTest.mockRejectedValueOnce(refusal);
    renderStep();

    expect(await screen.findByText("Certificate not trusted")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Trust this certificate" }),
    ).toBeNull();
  });

  it("keeps the trusted pin in a Settings draft", async () => {
    const refusal = Object.assign(
      new Error("This server's certificate isn't from a company Luna trusts."),
      {
        code: "certificate_not_trusted",
        status: 502,
        data: {
          steps: [{ label: "Certificate not trusted", ok: false }],
          fingerprint: "4F:A1:9C:E2",
          can_trust: true,
        },
      },
    );
    mocks.setupTest.mockRejectedValueOnce(refusal).mockResolvedValueOnce(answer);
    const { onChange } = renderStep({ mode: "settings" });

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Certificate not trusted")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Trust this certificate" }));

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({ trust_fingerprint: "4F:A1:9C:E2" }),
    );
  });

  it("offers the account that signed in when it is not the one typed", async () => {
    // The person approved the code with another Microsoft account. The test
    // names it, and one click points the backup at that account without a new
    // code.
    const mismatch = Object.assign(
      new Error(
        "You signed in as other@outlook.example, but this backup is for maria@chenfamily.example.",
      ),
      {
        code: "microsoft_account_mismatch",
        status: 422,
        data: {
          steps: [
            { label: "Reached the server", ok: true },
            { label: "Signed in", ok: false },
          ],
          signed_in: "other@outlook.example",
        },
      },
    );
    mocks.setupTest.mockRejectedValueOnce(mismatch).mockResolvedValueOnce(answer);
    const { onChange, onValid } = renderStep();

    fireEvent.click(
      await screen.findByRole("button", { name: "Use the signed-in account" }),
    );

    await waitFor(() => expect(mocks.setupTest).toHaveBeenCalledTimes(2));
    expect(mocks.setupTest).toHaveBeenLastCalledWith(
      file,
      expect.objectContaining({ address: "other@outlook.example" }),
    );
    expect(onChange).toHaveBeenCalledWith({ address: "other@outlook.example" });
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(true));
  });

  it("points at the sign-in details when Luna gave no reason", async () => {
    // A 500 with no sentence is the one answer the card cannot explain, so it
    // points at the sign-in details instead of blaming Luna.
    mocks.setupTest.mockRejectedValue(Object.assign(new Error(""), { status: 500, data: {} }));
    renderStep();

    expect(await screen.findByText("Check the sign-in details and try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
