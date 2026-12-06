import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import PaymentInput from "./PaymentInput.jsx";

const intent = { client_secret: "cs_1", publishable_key: "pk_1" };

function mockStripe(confirm) {
  const element = { mount: vi.fn(), destroy: vi.fn() };
  const elements = { create: vi.fn(() => element) };
  const stripe = { elements: vi.fn(() => elements), confirmPayment: confirm };
  /** @type {any} */ (window).Stripe = vi.fn(() => stripe);
  return { element, elements, stripe };
}

function setLocation(protocol, hostname = "example.com") {
  vi.spyOn(window, "location", "get").mockReturnValue(
    /** @type {any} */ ({ protocol, hostname }),
  );
}

describe("PaymentInput", () => {
  beforeEach(() => setLocation("https:"));
  afterEach(() => {
    vi.restoreAllMocks();
    delete (/** @type {any} */ (window)).Stripe;
  });

  it("refuses to run over http", () => {
    setLocation("http:");
    render(<PaymentInput question={{}} createIntent={vi.fn()} onPaid={vi.fn()} />);
    expect(screen.getByText("Payments only work on secure (https) links.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("allows localhost over http", () => {
    setLocation("http:", "localhost");
    render(<PaymentInput question={{}} createIntent={vi.fn()} onPaid={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Pay" })).toBeInTheDocument();
  });

  it("shows only the Paid pill when already paid", () => {
    render(<PaymentInput question={{}} value="pi_1" createIntent={vi.fn()} onPaid={vi.fn()} />);
    expect(screen.getByText("Paid")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the amount on the Pay button", () => {
    render(<PaymentInput question={{}} amountLabel="$12.50" createIntent={vi.fn()} onPaid={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Pay $12.50" })).toBeInTheDocument();
  });

  it("mounts the payment element, then reports the paid intent", async () => {
    const confirm = vi.fn().mockResolvedValue({ paymentIntent: { id: "pi_9", status: "succeeded" } });
    const { element, elements, stripe } = mockStripe(confirm);
    const createIntent = vi.fn().mockResolvedValue(intent);
    const onPaid = vi.fn();
    render(<PaymentInput question={{}} createIntent={createIntent} onPaid={onPaid} />);

    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));

    await vi.waitFor(() => expect(onPaid).toHaveBeenCalledWith("pi_9"));
    expect(/** @type {any} */ (window).Stripe).toHaveBeenCalledWith("pk_1");
    expect(stripe.elements).toHaveBeenCalledWith({ clientSecret: "cs_1" });
    expect(elements.create).toHaveBeenCalledWith("payment");
    expect(element.mount).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith({ elements, redirect: "if_required" });
  });

  it("shows Stripe's message when the payment is refused", async () => {
    mockStripe(vi.fn().mockResolvedValue({ error: { message: "Your card was declined." } }));
    const onPaid = vi.fn();
    render(<PaymentInput question={{}} createIntent={vi.fn().mockResolvedValue(intent)} onPaid={onPaid} />);
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));
    expect(await screen.findByText("Your card was declined.")).toBeInTheDocument();
    expect(onPaid).not.toHaveBeenCalled();
  });

  it("asks about a saved intent when returning from a redirect", async () => {
    const createIntent = vi.fn().mockResolvedValue({
      ...intent,
      id: "pi_saved",
      paid: true,
    });
    const onPaid = vi.fn();
    render(
      <PaymentInput
        question={{}}
        intentId="pi_saved"
        resume
        createIntent={createIntent}
        onPaid={onPaid}
      />,
    );

    await vi.waitFor(() => expect(onPaid).toHaveBeenCalledWith("pi_saved"));
    expect(createIntent).toHaveBeenCalledWith({ intentId: "pi_saved" });
  });

  it("drops a mounted element when the amount changes", async () => {
    const { element } = mockStripe(vi.fn());
    const createIntent = vi.fn().mockResolvedValue(intent);
    const onPaid = vi.fn();
    const { rerender } = render(
      <PaymentInput
        question={{}}
        amountLabel="$12.50"
        createIntent={createIntent}
        onPaid={onPaid}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pay $12.50" }));
    await screen.findByRole("button", { name: "Pay now" });

    rerender(
      <PaymentInput
        question={{}}
        amountLabel="$15.00"
        createIntent={createIntent}
        onPaid={onPaid}
      />,
    );

    expect(await screen.findByRole("button", { name: "Pay $15.00" })).toBeInTheDocument();
    expect(element.destroy).toHaveBeenCalled();
  });

  it("destroys the element on unmount", async () => {
    const { element } = mockStripe(vi.fn());
    const { unmount } = render(
      <PaymentInput question={{}} createIntent={vi.fn().mockResolvedValue(intent)} onPaid={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await screen.findByRole("button", { name: "Pay now" });
    unmount();
    expect(element.destroy).toHaveBeenCalled();
  });

  it("reports the intent id before the card is entered and asks for the saved one again", async () => {
    mockStripe(vi.fn());
    const createIntent = vi.fn().mockResolvedValue({ ...intent, id: "pi_7" });
    const onIntent = vi.fn();
    render(
      <PaymentInput
        question={{}}
        intentId="pi_7"
        createIntent={createIntent}
        onIntent={onIntent}
        onPaid={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    await screen.findByRole("button", { name: "Pay now" });
    expect(createIntent).toHaveBeenCalledWith({ intentId: "pi_7" });
    expect(onIntent).toHaveBeenCalledWith("pi_7");
  });

  it("starts only one payment when Pay is clicked twice in a row", async () => {
    mockStripe(vi.fn());
    /** @type {(v: any) => void} */ let release = () => {};
    const createIntent = vi.fn(() => new Promise((r) => (release = r)));
    render(<PaymentInput question={{}} createIntent={createIntent} onPaid={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Pay" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(createIntent).toHaveBeenCalledTimes(1);
    release(intent);
    await screen.findByRole("button", { name: "Pay now" });
  });

  it("disables Pay while the form is loading", async () => {
    /** @type {(v: any) => void} */ let release = () => {};
    const createIntent = vi.fn(() => new Promise((r) => (release = r)));
    mockStripe(vi.fn());
    render(<PaymentInput question={{}} createIntent={createIntent} onPaid={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Pay" }));
    expect(screen.getByRole("button", { name: "Pay" })).toBeDisabled();
    release(intent);
    expect(await screen.findByRole("button", { name: "Pay now" })).toBeEnabled();
  });
});
