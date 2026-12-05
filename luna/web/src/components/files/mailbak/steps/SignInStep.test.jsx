import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import SignInStep from "./SignInStep.jsx";

const mocks = vi.hoisted(() => ({
  microsoftStart: vi.fn(),
  microsoftPoll: vi.fn(),
}));

vi.mock("../api.js", () => ({
  microsoftStart: mocks.microsoftStart,
  microsoftPoll: mocks.microsoftPoll,
}));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

const fastmail = {
  address: "maria@chenfamily.example",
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
      <SignInStep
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

function renderStep(value, ctx = {}) {
  const onChange = vi.fn();
  const onValid = vi.fn();
  render(
    <Harness
      initial={value}
      onChange={onChange}
      ctx={{ file, canWrite: true, mode: "wizard", onValid, ...ctx }}
    />,
  );
  return { onChange, onValid };
}

describe("SignInStep", () => {
  it("shows the app-password form and turns valid when it is filled", async () => {
    const { onChange, onValid } = renderStep({
      address: "maria@chenfamily.example",
      signin: "app_password",
      password: "",
      check: fastmail,
    });

    expect(screen.getByRole("link", { name: /How to get one from Fastmail/ })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("App password"), { target: { value: "app-pass" } });
    expect(onChange).toHaveBeenCalledWith({ password: "app-pass" });
    await waitFor(() => expect(onValid).toHaveBeenLastCalledWith(true));
  });

  it("shows the Microsoft code when Outlook picked Microsoft sign-in", async () => {
    mocks.microsoftStart.mockResolvedValue({
      user_code: "K7QP-M2XD",
      verify_url: "https://microsoft.com/devicelogin",
      expires_in: 900,
      interval: 60,
    });
    renderStep({
      address: "maria@outlook.com",
      signin: "microsoft",
      check: {
        provider: "outlook",
        provider_name: "Outlook",
        signin: "microsoft",
        help: { kind: null, url: null },
      },
    });

    expect(await screen.findByText("K7QP-M2XD")).toBeTruthy();
    expect(screen.getByText("Waiting for you to sign in")).toBeTruthy();
  });

  it("asks for server details for a provider Luna does not know", async () => {
    renderStep({
      address: "maria@selfhosted.example",
      signin: "password",
      password: "",
      check: {
        provider: "generic",
        provider_name: "selfhosted.example",
        signin: "password",
        server: { host: "imap.selfhosted.example", port: 993, security: "tls" },
        help: { kind: "chatgpt", url: "https://chatgpt.com/?prompt=imap" },
      },
    });

    expect(screen.getByRole("link", { name: /Ask ChatGPT how to get one/ })).toBeTruthy();
    await waitFor(() =>
      expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Server")).value).toBe(
        "imap.selfhosted.example",
      ),
    );
  });
});
