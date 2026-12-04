import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import SignInFailure from "./SignInFailure.jsx";

describe("SignInFailure", () => {
  it("shows the server's plain sentence", () => {
    render(
      <Card>
        <SignInFailure error="The server said no. Check the password, and that it is an app password, not your usual one." />
      </Card>,
    );
    expect(screen.getByText(/The server said no/)).toBeTruthy();
  });

  it("renders nothing without a failure", () => {
    const { container } = render(
      <Card>
        <SignInFailure error={null} />
      </Card>,
    );
    expect(container.textContent).toBe("");
  });
});
