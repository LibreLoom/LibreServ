import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import UnlockPrompt from "./UnlockPrompt.jsx";

afterEach(() => vi.unstubAllGlobals());

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * @param {Record<string, any>} [props]
 * @param {{ surface?: "primary" | "secondary" }} [options]
 */
function show(props = {}, { surface = "secondary" } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const propsAll = { deviceName: "sdb", ...props };
  render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <div className={`${surface === "primary" ? "surface-primary" : "surface-secondary"} text-primary p-4`}>
          <UnlockPrompt {...propsAll} surface={surface} />
        </div>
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

  it("unlocks the physical device by name and says it unlocked and added", async () => {
    const fetchMock = vi.fn(async () => reply({ ok: true, drive_id: "d1", label: "Vault", added: true }));
    vi.stubGlobal("fetch", fetchMock);
    const onUnlocked = vi.fn();
    show({ onUnlocked });
    type("correct-horse-1");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledWith({ ok: true, drive_id: "d1", label: "Vault", added: true }));
    const [url, init] = /** @type {any} */ (fetchMock.mock.calls[0]);
    expect(url).toBe("/api/v1/drives/sdb/unlock");
    expect(JSON.parse(init.body)).toEqual({ password: "correct-horse-1" });
    expect(screen.getByLabelText("Drive password")).toHaveValue("");
    expect(await screen.findByText("Drive unlocked and added.")).toBeInTheDocument();
  });

  it("says Drive unlocked when the drive was already added", async () => {
    const fetchMock = vi.fn(async () => reply({ ok: true, drive_id: "d1", label: "Vault", added: false }));
    vi.stubGlobal("fetch", fetchMock);
    show({ deviceName: "sdd", surface: "primary" }, { surface: "primary" });
    type("pw");
    expect(await screen.findByText("Drive unlocked.")).toBeInTheDocument();
    expect(/** @type {any} */ (fetchMock.mock.calls[0])[0]).toBe("/api/v1/drives/sdd/unlock");
  });

  it("shows a wrong password under the field and no error toast", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "That password didn't work.", code: "wrong_password", locked_out: false }, 401)));
    show();
    type("nope");
    expect(await screen.findByText("That password didn't work.")).toBeInTheDocument();
    expect(screen.queryByText("Drive unlocked.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeEnabled();
  });

  it("says to wait when there have been too many tries, and stops trying", async () => {
    const fetchMock = vi.fn(async () => reply({ error: "Too many wrong tries. Wait a few minutes, then try again.", code: "too_many_tries" }, 429));
    vi.stubGlobal("fetch", fetchMock);
    show();
    type("anything");
    expect(await screen.findByText(/Wait a few minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
    expect(screen.getByLabelText("Drive password")).toBeDisabled();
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
    fireEvent.change(screen.getByLabelText("Drive password"), { target: { value: "again" } });
    expect(screen.getByText(/Too many wrong tries/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says when Luna is busy with the drive and stays editable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "Luna is already working on this drive. Wait until it finishes.", code: "drive_busy" }, 409)));
    show();
    type("anything");
    expect(await screen.findByText(/already working on this drive/)).toBeInTheDocument();
    expect(screen.getByLabelText("Drive password")).toBeEnabled();
  });

  it("shows a non-admin refusal inline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "Only an Admin can unlock this drive." }, 403)));
    show();
    type("pw");
    expect(await screen.findByText("Only an Admin can unlock this drive.")).toBeInTheDocument();
  });

  it("shows an unplugged drive's 404 inline", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "Luna can't see this drive. Plug it in and try again." }, 404)));
    show();
    type("pw");
    expect(await screen.findByText("Luna can't see this drive. Plug it in and try again.")).toBeInTheDocument();
  });

  it("runs beforeSend before posting to unlock, not unlock-and-add", async () => {
    const order = [];
    const fetchMock = vi.fn(async () => { order.push("send"); return reply({ ok: true, drive_id: "d9", label: "Photos", added: true }); });
    vi.stubGlobal("fetch", fetchMock);
    const onUnlocked = vi.fn();
    show({ deviceName: "sdq", buttonLabel: "Unlock and add", beforeSend: async () => { order.push("release"); }, onUnlocked });
    type("correct-horse-1");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledWith({ ok: true, drive_id: "d9", label: "Photos", added: true }));
    expect(/** @type {any} */ (fetchMock.mock.calls[0])[0]).toBe("/api/v1/drives/sdq/unlock");
    expect(order).toEqual(["release", "send"]);
  });
});
