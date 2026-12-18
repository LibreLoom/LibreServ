import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import AccountStep from "./AccountStep.jsx";

const mocks = vi.hoisted(() => ({ checkAddress: vi.fn() }));

vi.mock("../api.js", () => ({ checkAddress: mocks.checkAddress }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

const answer = {
  domain: "chenfamily.example",
  provider: "fastmail",
  provider_name: "Fastmail",
  signin: "app_password",
  server: { host: "imap.fastmail.com", port: 993, security: "tls" },
  help: { kind: "vendor", url: "https://www.fastmail.help/hc/articles/360058752854" },
  warning: null,
};

/** Stands in for the wizard: applies each patch to the step's value. */
function Harness({ initial, onChange, ctx }) {
  const [value, setValue] = useState(initial);
  return (
    <Card>
      <AccountStep
        value={value}
        onChange={(patch) => {
          onChange(patch);
          setValue((current) => ({ ...current, ...patch }));
        }}
        ctx={ctx}
      />
    </Card>
  );
}

function renderStep(overrides = {}) {
  const onChange = vi.fn();
  const onValid = vi.fn();
  const initial = {
    address: "maria@chenfamily.example",
    check: null,
    ...overrides.value,
  };
  render(
    <Harness
      initial={initial}
      onChange={onChange}
      ctx={{ file, canWrite: true, mode: "wizard", onValid, ...overrides.ctx }}
    />,
  );
  return { onChange, onValid };
}

beforeEach(() => {
  mocks.checkAddress.mockReset();
});

describe("AccountStep", () => {
  it("asks about the domain on blur and shows the provider it found", async () => {
    mocks.checkAddress.mockResolvedValue(answer);
    const { onChange, onValid } = renderStep();

    fireEvent.blur(screen.getByLabelText("Email address"));

    expect(mocks.checkAddress).toHaveBeenCalledWith(file, "maria@chenfamily.example");
    expect(await screen.findByText("Fastmail found")).toBeTruthy();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "fastmail",
        signin: "app_password",
        check: expect.objectContaining({ provider: "fastmail" }),
      }),
    );
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(true));
  });

  it("shows a loading card for the address while the check is on its way", async () => {
    /** @type {(value: any) => void} */
    let finish = () => {};
    mocks.checkAddress.mockReturnValue(new Promise((resolve) => {
      finish = resolve;
    }));
    renderStep();

    fireEvent.blur(screen.getByLabelText("Email address"));

    expect(await screen.findByText("Checking who hosts this mail")).toBeTruthy();
    expect(screen.getByText("chenfamily.example")).toBeTruthy();

    finish(answer);

    expect(await screen.findByText("Fastmail found")).toBeTruthy();
    expect(screen.queryByText("Checking who hosts this mail")).toBeNull();
  });

  it("shows a refused address in plain words", async () => {
    mocks.checkAddress.mockRejectedValue(
      Object.assign(
        new Error("No mail servers found for x.example. Check the address for typos."),
        { code: "no_mail_servers", status: 422 },
      ),
    );
    const { onValid } = renderStep({ value: { address: "maria@x.example" } });

    fireEvent.blur(screen.getByLabelText("Email address"));

    expect(await screen.findByText(/No mail servers found for x\.example/)).toBeTruthy();
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(false));
  });

  it("falls back to server details when the provider is wrong", async () => {
    mocks.checkAddress.mockResolvedValue(answer);
    const { onChange } = renderStep();

    fireEvent.blur(screen.getByLabelText("Email address"));
    fireEvent.click(await screen.findByRole("button", { name: "Not right?" }));

    expect(onChange).toHaveBeenCalledWith({ provider: "generic", signin: "password" });
    // The provider was found but is wrong, so the copy points at entering the
    // right server details rather than at a failed lookup.
    expect(await screen.findByText("Set up your own server details.")).toBeTruthy();
  });
});
