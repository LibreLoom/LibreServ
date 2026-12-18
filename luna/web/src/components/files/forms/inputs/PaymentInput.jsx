import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { CheckCircle2, CreditCard } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const STRIPE_SRC = "https://js.stripe.com/v3";
const LOAD_ERROR = "Luna could not load the payment form. Check your connection and try again.";

/** @type {Promise<any> | null} */
let stripePromise = null;

/** Loads Stripe.js once per page; a failed load is forgotten so a retry works. */
function loadStripe() {
  const w = /** @type {any} */ (typeof window !== "undefined" ? window : {});
  if (w.Stripe) return Promise.resolve(w.Stripe);
  if (stripePromise) return stripePromise;
  stripePromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = STRIPE_SRC;
    script.async = true;
    script.onload = () => (w.Stripe ? resolve(w.Stripe) : reject(new Error("no Stripe")));
    script.onerror = () => reject(new Error("load failed"));
    document.head.appendChild(script);
  }).catch((err) => {
    stripePromise = null;
    throw err;
  });
  return stripePromise;
}

/** Stripe only runs on https pages; localhost is allowed for development. */
function isSecureContext() {
  const { protocol, hostname } = window.location;
  return protocol === "https:" || hostname === "localhost" || hostname === "127.0.0.1";
}

/**
 * Stripe payment for a respondent. `value` is the paid intent id ('' until paid).
 *
 * The respondent's browser only reports what Stripe told it; lunad must fetch
 * the payment itself when the answer is sent and check status, amount and
 * form. So the parent should keep the ids this component reports: `onIntent`
 * fires the moment a payment exists (before any card is entered) and `onPaid`
 * when Stripe says it succeeded. Save both in the respondent's browser, and
 * on a return visit pass the saved id as `intentId`, so a reload or a failed
 * send asks for the same payment again and never starts a second charge.
 * `createIntent` receives `{ intentId }` for that, and may return
 * `amount_label` (the amount lunad worked out) to show instead of `amountLabel`.
 *
 * @param {{
 *   question?: object,
 *   value?: string,
 *   intentId?: string,
 *   amountLabel?: string,
 *   resume?: boolean,
 *   createIntent: (opts: { intentId: string }) => Promise<{ id?: string, paid?: boolean, client_secret: string, publishable_key: string, amount_label?: string }>,
 *   onIntent?: (intentId: string) => void,
 *   onPaid: (intentId: string) => void,
 *   disabled?: boolean,
 * }} props
 */
export default function PaymentInput({
  value = "",
  intentId = "",
  amountLabel = "",
  resume = false,
  createIntent,
  onIntent,
  onPaid,
  disabled = false,
}) {
  const mountRef = useRef(null);
  const elementRef = useRef(/** @type {any} */ (null));
  const sessionRef = useRef(/** @type {any} */ (null));
  const aliveRef = useRef(true);
  // Set at once, not after a render: a fast double click must not start two payments.
  const busyRef = useRef(false);
  const [serverLabel, setServerLabel] = useState("");
  const [phase, setPhase] = useState("idle"); // idle | loading | ready | paying
  const [error, setError] = useState("");

  const destroy = useCallback(() => {
    const el = elementRef.current;
    elementRef.current = null;
    sessionRef.current = null;
    try {
      el?.destroy?.();
    } catch {
      /* already gone */
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      destroy();
    };
  }, [destroy]);

  // The amount is part of the Stripe element. If an answer changes the price
  // after Pay was pressed, throw the mounted element away so the old amount
  // cannot be confirmed; the next Pay asks lunad for an intent at the new one.
  const amountRef = useRef(amountLabel);
  useEffect(() => {
    if (amountRef.current === amountLabel) return;
    amountRef.current = amountLabel;
    if (phase === "ready" || phase === "loading") {
      destroy();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the price changed under a mounted element, so drop back to idle
      setPhase("idle");
      setServerLabel("");
    }
  }, [amountLabel, phase, destroy]);

  const start = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const labelAtStart = amountRef.current;
    try {
      setError("");
      setPhase("loading");
      let intent;
      try {
        intent = await createIntent({ intentId });
      } catch (err) {
        if (!aliveRef.current) return;
        setError(/** @type {any} */ (err)?.message || "Luna could not start the payment. Try again.");
        setPhase("idle");
        return;
      }
      // An answer changed the price while the intent was being made. Drop the
      // answer; the next Pay asks for the new amount.
      if (!aliveRef.current || amountRef.current !== labelAtStart) {
        setPhase("idle");
        return;
      }
      // Hand the id up before anything else can fail, so it is never lost.
      if (intent?.id) onIntent?.(intent.id);
      // The saved payment already went through: nothing to enter, nothing to charge.
      if (intent?.paid && intent.id) {
        if (aliveRef.current) {
          setPhase("idle");
          onPaid(intent.id);
        }
        return;
      }
      if (intent?.amount_label) setServerLabel(intent.amount_label);
      let Stripe;
      try {
        Stripe = await loadStripe();
      } catch {
        if (!aliveRef.current) return;
        setError(LOAD_ERROR);
        setPhase("idle");
        return;
      }
      if (!aliveRef.current) return;
      try {
        const stripe = Stripe(intent.publishable_key);
        const elements = stripe.elements({ clientSecret: intent.client_secret });
        elementRef.current = elements.create("payment");
        sessionRef.current = { stripe, elements };
        setPhase("ready");
      } catch {
        setError(LOAD_ERROR);
        setPhase("idle");
      }
    } finally {
      busyRef.current = false;
    }
  }, [createIntent, intentId, onIntent, onPaid]);

  // A redirect payment method returns to this page with the intent saved in
  // storage. Ask the server about it once, so a finished payment fills the
  // answer and an open one can still be completed.
  const resumedRef = useRef(false);
  useEffect(() => {
    if (!resume || resumedRef.current || !intentId || value) return;
    resumedRef.current = true;
    start();
  }, [resume, intentId, value, start]);

  // Mount once the container div exists (phase "ready" renders it).
  useEffect(() => {
    if (phase !== "ready") return;
    const el = elementRef.current;
    if (el && mountRef.current) el.mount(mountRef.current);
  }, [phase]);

  const pay = useCallback(async () => {
    const session = sessionRef.current;
    if (!session || busyRef.current) return;
    busyRef.current = true;
    setError("");
    setPhase("paying");
    try {
      const { error: stripeError, paymentIntent } = await session.stripe.confirmPayment({
        elements: session.elements,
        redirect: "if_required",
      });
      if (!aliveRef.current) return;
      if (stripeError) {
        setError(stripeError.message || "The payment did not go through.");
        setPhase("ready");
        return;
      }
      if (paymentIntent?.status === "succeeded") {
        destroy();
        setPhase("idle");
        onPaid(paymentIntent.id);
        return;
      }
      setError("The payment is not finished yet. Try again.");
      setPhase("ready");
    } catch (err) {
      if (!aliveRef.current) return;
      setError(/** @type {any} */ (err)?.message || "The payment did not go through.");
      setPhase("ready");
    } finally {
      busyRef.current = false;
    }
  }, [destroy, onPaid]);

  if (value) {
    return (
      <Pill variant="success" className="m-late">
        <CheckCircle2 size={14} aria-hidden="true" />
        Paid
      </Pill>
    );
  }

  if (!isSecureContext()) {
    return <p className="text-sm">Payments only work on secure (https) links.</p>;
  }

  const showForm = phase === "ready" || phase === "paying";
  return (
    <div className="flex flex-col gap-3">
      {showForm ? (
        <>
          <div ref={mountRef} data-testid="payment-element" className="m-late" />
          <div>
            <Button
              type="button"
              variant="primary"
              onClick={pay}
              disabled={disabled || phase === "paying"}
            >
              <CreditCard size={ICON_SIZE.sm} aria-hidden="true" />
              Pay now
            </Button>
          </div>
        </>
      ) : (
        <div>
          <Button
            type="button"
            variant="primary"
            onClick={start}
            disabled={disabled || phase === "loading"}
          >
            <CreditCard size={ICON_SIZE.sm} aria-hidden="true" />
            {serverLabel || amountLabel ? `Pay ${serverLabel || amountLabel}` : "Pay"}
          </Button>
        </div>
      )}
      {error && <InlineError surface="primary">{error}</InlineError>}
    </div>
  );
}

PaymentInput.propTypes = {
  question: PropTypes.object,
  value: PropTypes.string,
  intentId: PropTypes.string,
  amountLabel: PropTypes.string,
  resume: PropTypes.bool,
  createIntent: PropTypes.func.isRequired,
  onIntent: PropTypes.func,
  onPaid: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
};
