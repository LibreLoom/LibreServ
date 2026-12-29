import { useState } from "react";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import NewPasswordFields from "./NewPasswordFields.jsx";

function Harness({ error = "", loading = false }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  return <NewPasswordFields idPrefix="t" password={password} again={again} onPassword={setPassword} onAgain={setAgain} error={error} loading={loading} />;
}

// Fields sit on a card (a modal), as in the encryption sheet.
const onCard = (ui) => render(<div className="surface-secondary text-primary p-4">{ui}</div>);

describe("NewPasswordFields", () => {
  it("asks for the password twice", () => {
    onCard(<Harness />);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByLabelText("Password, once more")).toBeInTheDocument();
  });

  it("shows no strength rules, whatever is typed", () => {
    onCard(<Harness />);
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "abc" } });
    expect(screen.queryByText("12+ chars")).toBeNull();
  });

  it("shows the caller's message under the second field", () => {
    onCard(<Harness error="The two passwords don't match." />);
    expect(screen.getByText("The two passwords don't match.")).toBeInTheDocument();
  });

  it("disables both fields while a password change is in flight", () => {
    onCard(<Harness loading />);
    expect(screen.getByLabelText("Password")).toBeDisabled();
    expect(screen.getByLabelText("Password, once more")).toBeDisabled();
  });
});
