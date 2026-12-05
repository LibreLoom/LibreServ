import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { useIsMdUp } from "./useIsMdUp.js";

function Probe() {
  const isMdUp = useIsMdUp();
  return <span>{isMdUp ? "desktop" : "phone"}</span>;
}

describe("useIsMdUp", () => {
  it("starts on the branch the current width allows", () => {
    // The test setup stubs matchMedia as "min-width queries match", so the
    // desktop branch is the one that must render here.
    render(<Probe />);
    expect(screen.getByText("desktop")).toBeInTheDocument();
  });
});
