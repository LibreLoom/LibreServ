import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import DriveEncryptionSheet from "./DriveEncryptionSheet.jsx";

afterEach(() => vi.unstubAllGlobals());

const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const PLAIN = { id: "d1", label: "Family photos", encrypted: false };
const OPEN = { id: "d1", label: "Family photos", encrypted: true };
const AWAY = { id: "d1", label: "Family photos", encrypted: true };

/**
 * Answers the state route for the drive, and records every other request.
 * The state route follows the frozen contract: no `locked` field, and
 * `unlocked` true iff the container is open, mounted and marker-verified.
 */
function stub(status, others = {}, extra = {}) {
  const calls = [];
  const encrypted = extra.encrypted !== undefined ? extra.encrypted : status !== "not_encrypted";
  const unlocked = extra.unlocked !== undefined ? extra.unlocked : status === "unlocked";
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    const u = String(url);
    if (u.endsWith("/encryption")) {
      return reply({
        drive_id: "d1",
        label: "Family photos",
        encrypted,
        unlocked,
        present: encrypted ? unlocked : status !== "disconnected",
        status,
        ...extra,
      });
    }
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    for (const [tail, answer] of Object.entries(others)) if (u.endsWith(tail)) return answer;
    return reply({ ok: true });
  }));
  return calls;
}

function show(drive, props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const handlers = { onClose: vi.fn(), onProtect: vi.fn(), onRemove: vi.fn() };
  render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <DriveEncryptionSheet drive={drive} {...handlers} {...props} />
      </QueryClientProvider>
    </ToastProvider>,
  );
  return handlers;
}

const GOOD = "brand-new-pass-2";
const fill = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("DriveEncryptionSheet: a plain drive", () => {
  it("says it isn't protected and offers only Protect", async () => {
    stub("not_encrypted");
    show(PLAIN);
    expect(await screen.findByText("Not protected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Protect with a password" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Erase drive/ })).toBeNull();
  });

  it("doesn't offer Protect when Luna can't protect this drive, and says why", async () => {
    stub("not_encrypted", {}, { can_protect: false, cant_protect_reason: "This is a test drive made from a folder. A folder can't be protected with a password." });
    show(PLAIN);
    expect(await screen.findByText(/test drive made from a folder/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Protect with a password" })).toBeNull();
  });

  it("asks for the password twice with the no-recovery warning, and refuses an empty or unmatched one", async () => {
    stub("not_encrypted");
    const { onProtect } = show(PLAIN);
    fireEvent.click(await screen.findByRole("button", { name: "Protect with a password" }));
    expect(screen.getByText(/no way to get this password back/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Enter a password.")).toBeInTheDocument();
    fill("Password", GOOD);
    fill("Password, once more", "different-pass-3");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("The two passwords don't match.")).toBeInTheDocument();
    expect(onProtect).not.toHaveBeenCalled();
  });

  it("hands the password to the erase window, and sends nothing itself", async () => {
    const calls = stub("not_encrypted");
    const { onProtect } = show(PLAIN);
    fireEvent.click(await screen.findByRole("button", { name: "Protect with a password" }));
    fill("Password", GOOD);
    fill("Password, once more", GOOD);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onProtect).toHaveBeenCalledWith(PLAIN, GOOD));
    expect(calls).toEqual([]);
  });
});

describe("DriveEncryptionSheet: a protected drive", () => {
  it("offers Lock, Change password and Remove protection when it is open", async () => {
    stub("unlocked");
    show(OPEN);
    expect(await screen.findByText("Protected · Unlocked")).toBeInTheDocument();
    for (const name of ["Lock", "Change password", "Remove protection"]) expect(screen.getByRole("button", { name })).toBeEnabled();
    expect(screen.queryByLabelText("Drive password")).toBeNull();
  });

  it("locks it by drive id", async () => {
    const calls = stub("unlocked");
    show(OPEN);
    fireEvent.click(await screen.findByRole("button", { name: "Lock" }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/v1/drives/d1/lock"))).toBe(true));
    expect(await screen.findByText("Drive locked.")).toBeInTheDocument();
  });

  it("shows why locking was refused, in the sheet", async () => {
    stub("unlocked", { "/lock": reply({ error: "Something is still using this drive. Close any files open from it, then try again.", code: "drive_busy" }, 409) });
    show(OPEN);
    fireEvent.click(await screen.findByRole("button", { name: "Lock" }));
    expect(await screen.findByText(/Something is still using this drive/)).toBeInTheDocument();
  });

  it("changes the password with the current one, and says a wrong current one under its field", async () => {
    const calls = stub("unlocked", { "/password": reply({ error: "That password didn't work.", code: "wrong_password" }, 401) });
    show(OPEN);
    fireEvent.click(await screen.findByRole("button", { name: "Change password" }));
    fill("Current password", "nope");
    fill("New password", GOOD);
    fill("New password, once more", GOOD);
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("That password didn't work.")).toBeInTheDocument();
    expect(calls.find((c) => c.url.endsWith("/password"))?.body).toEqual({ current_password: "nope", new_password: GOOD });
  });

  it("says plainly that removing protection erases the drive, then hands off without a password", async () => {
    const calls = stub("unlocked");
    const { onRemove } = show(OPEN);
    fireEvent.click(await screen.findByRole("button", { name: "Remove protection" }));
    expect(screen.getByText(/erases everything on/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove protection and erase" }));
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith(OPEN));
    expect(calls).toEqual([]);
  });

  it("shows a disconnected protected drive with no unlock prompt and its actions off", async () => {
    stub("disconnected", {}, { encrypted: true, unlocked: false, present: false });
    show(AWAY);
    expect(await screen.findByText("Protected · Not connected")).toBeInTheDocument();
    expect(screen.getByText(/This drive isn't connected\. Unlock it from Locked drives on the Files page/)).toBeInTheDocument();
    for (const name of ["Lock", "Change password", "Remove protection"]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    expect(screen.queryByLabelText("Drive password")).toBeNull();
  });

  it("turns Protect off for a disconnected plain drive", async () => {
    stub("disconnected", {}, { encrypted: false, unlocked: false, present: false });
    show(PLAIN);
    expect(await screen.findByText("Plug it in to change its protection.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Protect with a password" })).toBeDisabled();
  });

  it("shows Being erased while formatting and turns actions off", async () => {
    stub("formatting", {}, { encrypted: true, unlocked: false, present: false });
    show(OPEN);
    expect(await screen.findByText("Being erased")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lock" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change password" })).toBeDisabled();
  });

  it("shows a lock-out under the current password and stops further tries", async () => {
    const calls = stub("unlocked", {
      "/password": reply({ error: "Too many wrong tries. Wait a few minutes, then try again.", code: "too_many_tries" }, 429),
    });
    show(OPEN);
    fireEvent.click(await screen.findByRole("button", { name: "Change password" }));
    fill("Current password", "nope");
    fill("New password", GOOD);
    fill("New password, once more", GOOD);
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/Wait a few minutes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change password" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(calls.filter((c) => c.url.endsWith("/password"))).toHaveLength(1);
  });
});
