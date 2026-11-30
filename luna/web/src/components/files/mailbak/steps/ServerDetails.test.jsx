import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ServerDetails from "./ServerDetails.jsx";

const check = {
  address: "maria@selfhosted.example",
  provider: "generic",
  provider_name: "selfhosted.example",
  signin: "password",
  server: { host: "imap.selfhosted.example", port: 993, security: "tls" },
  help: { kind: "chatgpt", url: "https://chatgpt.com/?prompt=imap%20app%20password" },
};

function Harness({ initial, onChange }) {
  const [value, setValue] = useState(initial);
  return (
    <Card>
      <ServerDetails
        value={value}
        onChange={(patch) => {
          onChange(patch);
          setValue((current) => ({ ...current, ...patch }));
        }}
      />
    </Card>
  );
}

function renderDetails(onChange = vi.fn()) {
  render(
    <Harness
      initial={{ address: "maria@selfhosted.example", check, signin: "password", password: "" }}
      onChange={onChange}
    />,
  );
  return onChange;
}

describe("ServerDetails", () => {
  it("fills in the guess from the address check", async () => {
    renderDetails();

    await waitFor(() =>
      expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Server")).value).toBe(
        "imap.selfhosted.example",
      ),
    );
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Port")).value).toBe("993");
    expect(/** @type {HTMLInputElement} */ (screen.getByLabelText("Username")).value).toBe(
      "maria@selfhosted.example",
    );
    expect(screen.getByRole("link", { name: /Ask ChatGPT how to get one/ })).toBeTruthy();
  });

  it("reports each edited field", async () => {
    const onChange = renderDetails();
    await waitFor(() => expect(screen.getByLabelText("Port")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "mail-pass" } });
    expect(onChange).toHaveBeenCalledWith({ password: "mail-pass" });

    fireEvent.change(screen.getByLabelText("Server"), { target: { value: "mail.example" } });
    expect(onChange).toHaveBeenCalledWith({ host: "mail.example" });
  });
});
