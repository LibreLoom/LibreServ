import { useState } from "react";
import { startCheckout } from "../billing/checkout.js";
import { Button } from "./ui/button.jsx";

/**
 * Sends the person to Stripe's payment page. While the browser leaves, the
 * button stays busy. onDone runs when nothing needed paying (already paid, or a
 * test setup without Stripe) and receives (kind, extra), where extra is the
 * checkout start response (it may carry entry_id, device_id, device_token).
 * `entryId` names the one Luna being billed.
 * @param {{
 *   kind: import("../billing/checkout.js").CheckoutKind,
 *   returnTo: import("../billing/checkout.js").CheckoutReturn,
 *   entryId?: string,
 *   context?: { add?: boolean, resumeDevice?: string, deviceId?: string },
 *   children: import("react").ReactNode,
 *   onDone?: (kind: string, extra?: any) => unknown,
 *   onError?: (err: Error & { data?: any }) => unknown,
 *   loading?: boolean,
 *   className?: string,
 * }} props
 */
export function CheckoutButton({ kind, returnTo, entryId, context, children, onDone, onError, loading = false, className = "w-full" }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      type="button"
      size="lg"
      className={className}
      loading={loading || busy}
      data-testid={`checkout-${kind}`}
      onClick={async () => {
        setBusy(true);
        try {
          const res = await startCheckout(kind, returnTo, entryId, context);
          if (res.done) {
            setBusy(false);
            await onDone?.(kind, res);
          }
        } catch (err) {
          setBusy(false);
          onError?.(err);
        }
      }}
    >
      {children}
    </Button>
  );
}
