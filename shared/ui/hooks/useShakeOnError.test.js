import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import useShakeOnError from "../hooks/useShakeOnError";

function mockElement() {
  const el = document.createElement("input");
  const animate = vi.fn(() => ({ cancel: vi.fn() }));
  el.animate = /** @type {typeof el.animate} */ (/** @type {unknown} */ (animate));
  el.getAnimations = vi.fn(() => []);
  return { el, animate };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useShakeOnError", () => {
  it("shakes when the trigger first appears", () => {
    const { el, animate } = mockElement();
    const ref = { current: el };

    const { rerender } = renderHook(({ trigger }) => useShakeOnError(trigger, ref), {
      initialProps: { trigger: null },
    });

    expect(animate).not.toHaveBeenCalled();

    rerender({ trigger: "Invalid password" });
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it("does not shake when mounted with a trigger already present", () => {
    const { el, animate } = mockElement();
    const ref = { current: el };

    const { rerender } = renderHook(({ trigger }) => useShakeOnError(trigger, ref), {
      initialProps: { trigger: "Stale error" },
    });
    expect(animate).not.toHaveBeenCalled();

    // A genuinely new failure after mount still shakes.
    rerender({ trigger: "Different error" });
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it("shakes again on form resubmit while the trigger is unchanged", () => {
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(
      ({ trigger, loading }) => useShakeOnError(trigger, ref, { loading }),
      { initialProps: { trigger: null, loading: false } },
    );
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    rerender({ trigger: "401", loading: true });
    expect(animate).toHaveBeenCalledTimes(1);

    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(2);

    form.remove();
  });

  it("shakes right after a resubmit when loading is not wired and the failure is still there", () => {
    vi.useFakeTimers();
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(({ trigger }) => useShakeOnError(trigger, ref), {
      initialProps: { trigger: null },
    });
    rerender({ trigger: "Required" });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(animate).toHaveBeenCalledTimes(1);
    act(() => {
      vi.runAllTimers();
    });

    expect(animate).toHaveBeenCalledTimes(2);

    form.remove();
  });

  it("does not shake on a resubmit that clears the failure", () => {
    vi.useFakeTimers();
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(({ trigger }) => useShakeOnError(trigger, ref), {
      initialProps: { trigger: null },
    });
    rerender({ trigger: "Required" });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    // The submit handler clears the error as it starts.
    rerender({ trigger: "" });
    act(() => {
      vi.runAllTimers();
    });

    expect(animate).toHaveBeenCalledTimes(1);

    form.remove();
  });

  it("does not shake when a loading resubmit succeeds and clears the failure", () => {
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(
      ({ trigger, loading }) => useShakeOnError(trigger, ref, { loading }),
      { initialProps: { trigger: null, loading: false } },
    );
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    rerender({ trigger: "", loading: true });
    rerender({ trigger: "", loading: false });

    expect(animate).toHaveBeenCalledTimes(1);

    form.remove();
  });

  it("shakes once when a failing resubmit clears then re-raises the same error", () => {
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(
      ({ trigger, loading }) => useShakeOnError(trigger, ref, { loading }),
      { initialProps: { trigger: null, loading: false } },
    );
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    rerender({ trigger: "", loading: true });
    rerender({ trigger: "401", loading: false });

    expect(animate).toHaveBeenCalledTimes(2);

    form.remove();
  });

  it("does not shake for loading that has nothing to do with a resubmit", () => {
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(
      ({ trigger, loading }) => useShakeOnError(trigger, ref, { loading }),
      { initialProps: { trigger: null, loading: false } },
    );
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(1);

    // First a real resubmit, shaken at the end of the attempt.
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    rerender({ trigger: "401", loading: true });
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(2);

    // Then loading toggles for some other reason, with no submit.
    rerender({ trigger: "401", loading: true });
    rerender({ trigger: "401", loading: false });
    expect(animate).toHaveBeenCalledTimes(2);

    form.remove();
  });

  it("shakes on a loading form's resubmit that fails synchronously without loading", () => {
    vi.useFakeTimers();
    const form = document.createElement("form");
    const { el, animate } = mockElement();
    form.appendChild(el);
    document.body.appendChild(form);
    const ref = { current: el };

    const { rerender } = renderHook(
      ({ trigger, loading }) => useShakeOnError(trigger, ref, { loading }),
      { initialProps: { trigger: null, loading: false } },
    );
    rerender({ trigger: "Enter a name", loading: false });
    expect(animate).toHaveBeenCalledTimes(1);

    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    act(() => {
      vi.runAllTimers();
    });

    expect(animate).toHaveBeenCalledTimes(2);

    form.remove();
  });
});
