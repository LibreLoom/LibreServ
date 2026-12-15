import { useCallback, useRef } from "react";
import { useLocation } from "react-router-dom";

/**
 * A one-shot request handed to a route through `location.state`.
 *
 * The request stays pending across re-renders until the consumer calls
 * `consume()`, and is tied to the navigation entry (`location.key`) so it
 * fires at most once. A consumer that is not ready yet can wait for its data
 * and try again on the next render.
 *
 * @param {string} key
 */
export default function useNavigationIntent(key) {
  const location = useLocation();
  const consumedFor = useRef("");
  const value = location.state?.[key];
  const pending = value !== undefined && value !== null && value !== false && consumedFor.current !== location.key;
  const consume = useCallback(() => {
    consumedFor.current = location.key;
  }, [location.key]);
  return {
    pending,
    value: pending ? value : undefined,
    consume,
    locationKey: location.key,
  };
}
