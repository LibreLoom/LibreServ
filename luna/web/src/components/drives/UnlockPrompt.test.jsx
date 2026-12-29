import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import UnlockPrompt from "./UnlockPrompt.jsx";

afterEach(() => vi.unstubAllGlobals());

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function show(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <div className="surface-secondary text-primary p-4"><UnlockPrompt driveId="d1" {...props} /></div>
      </QueryClientProvider>
    </ToastProvider>,
  );
}

function type(password) {
  fireEvent.change(screen.getByLabelText("Drive password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: /Unlock/ }));
}

describe("UnlockPrompt", () => {
  it("won't send an empty password", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    show();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("unlocks a drive Luna has, and tells the caller", async () => {
    const fetchMock = vi.fn(async () => reply({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const onUnlocked = vi.fn();
    show({ onUnlocked });
    type("correct-horse-1");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    const [url, init] = /** @type {any} */ (fetchMock.mock.calls[0]);
    expect(url).toBe("/api/v1/drives/d1/unlock");
    expect(JSON.parse(init.body)).toEqual({ password: "correct-horse-1" });
    expect(screen.getByLabelText("Drive password")).toHaveValue("");
  });

  it("shows a wrong password under the field", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "That password didn't work.", code: "wrong_password", locked_out: false }, 401)));
    show();
    type("nope");
    expect(await screen.findByText("That password didn't work.")).toBeInTheDocument();
  });

  it("says to wait when there have been too many tries, and stops trying", async () => {
    const fetchMock = vi.fn(async () => reply({ error: "Too many wrong tries. Wait a few minutes, then try again.", code: "too_many_tries" }, 429));
    vi.stubGlobal("fetch", fetchMock);
    show();
    type("anything");
    expect(await screen.findByText(/Wait a few minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops trying when the last wrong password locked the user out", async () => {
    const fetchMock = vi.fn(async () => reply({
      error: "That password didn't work. Too many wrong tries, so wait a few minutes before trying again.",
      code: "wrong_password",
      locked_out: true,
    }, 401));
    vi.stubGlobal("fetch", fetchMock);
    show();
    type("nope");
    expect(await screen.findByText(/Too many wrong tries/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says when Luna is busy with the drive", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "Luna is already working on this drive. Wait until it finishes.", code: "drive_busy" }, 409)));
    show();
    type("anything");
    expect(await screen.findByText(/already working on this drive/)).toBeInTheDocument();
  });

  it("adds a drive Luna hasn't added through unlock-and-add, letting go of the look first", async () => {
    const order = [];
    const fetchMock = vi.fn(async () => { order.push("send"); return reply({ ok: true, drive_id: "d9" }); });
    vi.stubGlobal("fetch", fetchMock);
    const onUnlocked = vi.fn();
    show({ driveId: undefined, deviceName: "sdq", buttonLabel: "Unlock and add", beforeSend: async () => { order.push("release"); }, onUnlocked });
    type("correct-horse-1");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledWith({ ok: true, drive_id: "d9" }));
    expect(/** @type {any} */ (fetchMock.mock.calls[0])[0]).toBe("/api/v1/drives/sdq/unlock-and-add");
    expect(order).toEqual(["release", "send"]);
  });
});
