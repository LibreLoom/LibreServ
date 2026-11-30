import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import AppPasswordForm from "./AppPasswordForm.jsx";

const check = {
  provider_name: "Fastmail",
  help: { kind: "vendor", url: "https://www.fastmail.help/hc/articles/360058752854" },
  warning: null,
};

const gmailCheck = {
  provider_name: "Gmail",
  help: { kind: "vendor", url: "https://support.google.com/accounts/answer/185833" },
  warning:
    "App passwords need 2-step verification, and Google can stop allowing them. New mail then stops syncing, but everything already backed up stays.",
};

function renderForm(value, onChange = vi.fn()) {
  render(
    <Card>
      <AppPasswordForm value={value} onChange={onChange} />
    </Card>,
  );
  return onChange;
}

describe("AppPasswordForm", () => {
  it("links to the provider's own page and types the password", () => {
    const onChange = renderForm({ password: "", check });

    expect(
      screen.getByRole("link", { name: /How to get one from Fastmail/ }).getAttribute("href"),
    ).toBe(check.help.url);
    expect(
      screen.getByText("Luna keeps this password on this Luna only. It is not stored in the backup file."),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("App password"), { target: { value: "app-pass" } });
    expect(onChange).toHaveBeenCalledWith({ password: "app-pass" });
  });

  it("shows the provider's warning when there is one", () => {
    renderForm({ password: "", check: gmailCheck });
    expect(screen.getByText(/App passwords need 2-step verification/)).toBeTruthy();
  });

  it("asks ChatGPT when the provider has no help page of its own", () => {
    renderForm({
      password: "",
      check: {
        provider_name: "selfhosted.example",
        help: { kind: "chatgpt", url: "https://chatgpt.com/?prompt=imap" },
        warning: null,
      },
    });
    expect(screen.getByRole("link", { name: /Ask ChatGPT how to get one/ })).toBeTruthy();
  });
});
