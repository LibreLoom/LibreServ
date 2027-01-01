import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LunaPage from "./LunaPage.jsx";
import { api } from "../api.js";
import { formatWhen } from "../lib/offsiteTree.js";
import { startStepUp } from "../lib/stepUp.js";

const refreshMe = vi.fn();
const authState = vi.hoisted(() => ({ me: { email: "owner@example.com", email_verified: true } }));
const stepUpState = vi.hoisted(() => ({ steppedUp: true, refresh: vi.fn() }));

vi.mock("../api.js", () => ({
  api: vi.fn(),
}));

vi.mock("../lib/stepUp.js", async (importOriginal) => ({
  ...(await importOriginal()),
  startStepUp: vi.fn(),
}));

vi.mock("../hooks/useStepUp.js", () => ({
  useStepUp: () => ({
    ready: true,
    steppedUp: stepUpState.steppedUp,
    expiresAt: 0,
    refresh: stepUpState.refresh,
  }),
}));

vi.mock("../context/AuthContext.jsx", () => ({
  useAuth: () => ({
    me: authState.me,
    refreshMe,
    logout: vi.fn(),
  }),
}));

vi.mock("../context/ThemeContext.jsx", () => ({
  useTheme: () => ({ toggle: vi.fn() }),
}));

function mount() {
  return render(
    <MemoryRouter>
      <LunaPage />
    </MemoryRouter>,
  );
}

/** True when `first` sits before `second` in the document. */
function comesBefore(first, second) {
  return Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function boundDevice(overrides = {}) {
  return {
    id: "dev_1",
    state: "bound",
    hostname: "photos.luna.servers.libreloom.org",
    online: true,
    device_token_hint: "…1PZH",
    can_reveal_device_token: true,
    ...overrides,
  };
}

describe("LunaPage one Luna", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stepUpState.steppedUp = true;
    authState.me = { email: "owner@example.com", email_verified: true };
    api.mockResolvedValue({ devices: [] });
  });

  it("sends owners without a Luna to official or bring-your-own setup", async () => {
    mount();
    expect(await screen.findByRole("heading", { name: "Lunas" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Lunas" })).toBeTruthy();
    expect(await screen.findByText("No Lunas yet")).toBeTruthy();
    expect(screen.getByText("Pair a Luna with its device token, or set up one you installed yourself.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Start setup/i }).getAttribute("href")).toBe("/onboarding");
    expect(screen.getByRole("link", { name: /I installed Luna myself/i }).getAttribute("href")).toBe(
      "/diyonboarding",
    );
    expect(screen.queryByText(/My Luna/i)).toBeNull();
    expect(screen.queryByText(/No Luna paired yet/i)).toBeNull();
    expect(screen.queryByText(/Signed in as/i)).toBeNull();
    expect(screen.queryByTestId("luna-device-loading")).toBeNull();
    expect(screen.queryByTestId("luna-device-error")).toBeNull();
    expect(screen.queryByTestId("device-tokens")).toBeNull();
    expect(screen.queryByTestId("add-a-luna")).toBeNull();
    expect(screen.queryByRole("button", { name: /Get a new device token/i })).toBeNull();
    expect(screen.queryByText(/Your Lunas/i)).toBeNull();
    expect(screen.queryByText(/Connect another Luna/i)).toBeNull();
  });

  it("gives loading, a failed read, and an empty account their own cards", async () => {
    let resolveDevices;
    api.mockImplementation((path) => {
      if (path === "/api/v1/account/devices") {
        return new Promise((resolve) => {
          resolveDevices = resolve;
        });
      }
      return Promise.resolve({});
    });
    mount();

    expect(await screen.findByTestId("luna-device-loading")).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.getByText("Loading…")).not.toHaveClass("animate-pulse");

    await act(async () => {
      resolveDevices({ devices: [] });
    });
    expect(await screen.findByTestId("luna-device-empty")).toBeTruthy();
    expect(screen.queryByTestId("luna-device-loading")).toBeNull();
  });

  it("shows only the error and Try again when the account cannot be read", async () => {
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") throw new Error("Luna Connect could not read this account's Lunas. Try again.");
      return {};
    });
    mount();

    const card = await screen.findByTestId("luna-device-error");
    expect(within(card).getByRole("alert")).toHaveTextContent("Luna Connect could not read this account's Lunas.");
    expect(within(card).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByTestId("luna-device-empty")).toBeNull();
    expect(screen.queryByRole("link", { name: /Start setup/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /I installed Luna myself/i })).toBeNull();
    expect(screen.queryByTestId("device-tokens")).toBeNull();
  });

  it("shows a resume banner when onboarding is incomplete", async () => {
    authState.me = {
      email: "owner@example.com",
      email_verified: true,
      onboarding_path: "diy",
      onboarding_step: "domain",
    };
    mount();
    expect(await screen.findByText(/You still have setup to finish/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Resume setup/i }).getAttribute("href")).toBe("/diyonboarding");
  });

  it("shows one card per bound Luna, plus account-level tokens and an Add a Luna section", async () => {
    api.mockResolvedValue({
      devices: [
        boundDevice(),
        boundDevice({ id: "dev_2", hostname: "extra.luna.servers.libreloom.org", online: false }),
      ],
    });
    mount();
    const hostnameLink = await screen.findByRole("link", { name: "photos.luna.servers.libreloom.org" });
    expect(hostnameLink.getAttribute("href")).toBe("https://photos.luna.servers.libreloom.org");
    expect(hostnameLink.getAttribute("target")).toBe("_blank");
    expect(hostnameLink.getAttribute("rel")).toBe("noreferrer");
    expect(screen.getAllByTestId("luna-hostname-hero")).toHaveLength(2);
    expect(screen.getAllByTestId("luna-device-toolbar")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "extra.luna.servers.libreloom.org" })).toBeTruthy();
    expect(screen.getByTestId("add-a-luna")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Set up another Luna" }).getAttribute("href")).toBe("/onboarding?add=1");
    expect(screen.getByRole("link", { name: "Add a Luna I installed myself" }).getAttribute("href")).toBe("/diyonboarding?add=1");
    expect(screen.getAllByRole("button", { name: /^Disconnect$/ })).toHaveLength(2);

    // Showing a token is an account-level action, never a block in every card.
    for (const card of screen.getAllByTestId("luna-device-card")) {
      expect(within(card).queryByTestId("device-token-reveal")).toBeNull();
    }
    const tokens = screen.getByTestId("device-tokens");
    expect(within(tokens).getByRole("heading", { name: "Device tokens" })).toBeTruthy();
    expect(within(tokens).getAllByTestId("luna-device-token")).toHaveLength(2);
    expect(within(tokens).getAllByRole("button", { name: /Show token/i })).toHaveLength(2);
    // Tokens sit after the Luna cards and before Add a Luna.
    expect(comesBefore(screen.getAllByTestId("luna-device-card")[1], tokens)).toBe(true);
    expect(comesBefore(tokens, screen.getByTestId("add-a-luna"))).toBe(true);
  });

  it("disconnecting one Luna removes only that card", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") {
        return {
          devices: [
            boundDevice(),
            boundDevice({ id: "dev_2", hostname: "extra.luna.servers.libreloom.org", online: false }),
          ],
        };
      }
      if (path === "/api/v1/devices/dev_1" && opts?.method === "DELETE") return { ok: true };
      return {};
    });
    mount();
    const firstCard = (await screen.findAllByTestId("luna-device-card"))[0];
    fireEvent.click(within(firstCard).getByRole("button", { name: /^Disconnect$/ }));
    const confirm = within(firstCard).getByTestId("luna-disconnect-confirm");
    expect(within(confirm).getByText(/disconnects photos from your account/i)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: /^Disconnect$/ }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1", { method: "DELETE" }));
    await waitFor(() => expect(screen.queryByRole("link", { name: "photos.luna.servers.libreloom.org" })).toBeNull());
    expect(screen.getByRole("link", { name: "extra.luna.servers.libreloom.org" })).toBeTruthy();
    expect(screen.getAllByTestId("luna-device-card")).toHaveLength(1);
  });

  it("shows a per-Luna resume banner linking to that device", async () => {
    authState.me = {
      email: "owner@example.com",
      email_verified: true,
      lunas: [
        {
          entry_id: "entry_1",
          device_id: "dev_1",
          onboarding_path: "official",
          onboarding_step: "domain",
          has_bound_device: true,
          billing_status: "none",
          has_card: false,
        },
      ],
    };
    api.mockResolvedValue({
      devices: [boundDevice({ hostname: null, online: false })],
    });
    mount();
    expect(await screen.findByText(/Finish setup for Luna 1\./i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Resume setup/i }).getAttribute("href")).toBe(
      "/onboarding?add=1&resume_device=dev_1",
    );
    // One resume action, not a second "Finish setup" link in the address block.
    expect(screen.queryByRole("link", { name: "Finish setup" })).toBeNull();
  });

  it("resets only this Luna's tunnel link after inline confirmation", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/devices/dev_1/regenerate-tunnel" && opts?.method === "POST") return { ok: true };
      return {};
    });
    mount();
    const card = await screen.findByTestId("luna-device-card");
    const toolbar = within(card).getByTestId("luna-device-toolbar");
    fireEvent.click(within(toolbar).getByRole("button", { name: "Reset tunnel link" }));
    const confirm = within(card).getByTestId("luna-reset-tunnel-confirm");
    // The trigger stays mounted while its confirm is open.
    const trigger = within(toolbar).getByRole("button", { name: "Reset tunnel link" });
    expect(trigger).toBeDisabled();
    expect(within(confirm).getByText(/gets a new tunnel link/i)).toBeTruthy();
    expect(within(confirm).getByText(/within about 5 minutes/i)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Reset tunnel link" }));
    await waitFor(() => expect(api).toHaveBeenCalledWith(
      "/api/v1/devices/dev_1/regenerate-tunnel",
      { method: "POST", body: "{}" },
    ));
    expect(await within(card).findByText(/Tunnel link reset/i)).toBeTruthy();
  });

  it("closes the pairing window instead of unlinking the Luna", async () => {
    let current = boundDevice({
      state: "pairing",
      hostname: "stale.luna.servers.libreloom.org",
      online: false,
      pairing_id: "pair_9",
      pairing_reopen: true,
    });
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [current] };
      if (path === "/api/v1/devices/pair/pair_9" && opts?.method === "DELETE") {
        // A reopened window that closes keeps the account link.
        current = boundDevice({ online: false });
        return { ok: true };
      }
      return {};
    });
    mount();
    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.getByText(/Waiting for Luna to finish pairing/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "stale.luna.servers.libreloom.org" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Disconnect$/ })).toBeNull();

    fireEvent.click(within(screen.getByTestId("luna-device-toolbar")).getByRole("button", { name: "Cancel pairing" }));
    const confirm = screen.getByTestId("luna-cancel-pairing-confirm");
    expect(within(confirm).getByText(
      "This closes pairing again. This Luna stays on your account with its name and address.",
    )).toBeTruthy();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel pairing" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/pair/pair_9", { method: "DELETE" }));
    expect(
      api.mock.calls.some(([path, opts]) => path === "/api/v1/devices/dev_1" && opts?.method === "DELETE"),
    ).toBe(false);
    // Closing the window keeps the account link, so the Luna comes back as bound.
    expect(await screen.findByRole("button", { name: /^Disconnect$/ })).toBeTruthy();
    expect(screen.queryByText(/No Luna paired yet/i)).toBeNull();
    // The window is gone, so the page says what to do next.
    expect(await screen.findByText("Pairing closed. Pair this Luna again.")).toBeTruthy();
  });

  it("offers no cancel action while a pairing window has no id", async () => {
    api.mockResolvedValue({
      devices: [boundDevice({ state: "pairing", hostname: null, online: false, pairing_reopen: false })],
    });
    mount();

    expect(await screen.findByText("Pairing")).toBeTruthy();
    const toolbar = screen.getByTestId("luna-device-toolbar");
    expect(within(toolbar).queryByRole("button", { name: "Cancel pairing" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Disconnect$/ })).toBeNull();
  });

  it.each([undefined, "unknown-state"])("fails closed for missing or unknown production state %s", async (state) => {
    api.mockResolvedValue({ devices: [boundDevice({ state, hostname: "stale.luna.servers.libreloom.org" })] });
    mount();

    expect(await screen.findByTestId("luna-state-unavailable")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "stale.luna.servers.libreloom.org" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Disconnect/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reconnect/i })).toBeNull();
  });

  it("recovers a revoked Luna after email step-up", async () => {
    let current = boundDevice({ state: "revoked", online: false });
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [current] };
      if (path === "/api/v1/devices/dev_1/recover" && opts?.method === "POST") {
        current = boundDevice({ state: "pairing", hostname: null, online: false });
        return { pairing_id: "pair_1" };
      }
      return {};
    });
    mount();

    expect(await screen.findByText("Reconnect required")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "photos.luna.servers.libreloom.org" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Disconnect$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    const form = screen.getByTestId("luna-recover-form");
    expect(within(form).queryByLabelText(/password/i)).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1/recover", {
      method: "POST",
      body: "{}",
      cache: "no-store",
    }));
    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.getByText(/Reconnect started/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "photos.luna.servers.libreloom.org" })).toBeNull();
    expect(refreshMe).toHaveBeenCalled();
  });

  it("keeps a revoked Luna disconnected when recovery fails", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ state: "revoked", online: false })] };
      if (path === "/api/v1/devices/dev_1/recover" && opts?.method === "POST") {
        throw new Error("Luna Connect did not start recovery. Try again.");
      }
      return {};
    });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    const form = screen.getByTestId("luna-recover-form");
    fireEvent.click(within(form).getByRole("button", { name: "Reconnect" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Luna Connect did not start recovery. Try again.");
    expect(alert).toHaveClass("text-foreground");
    expect(alert).not.toHaveClass("text-error");
    expect(screen.getByText("Reconnect required")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "photos.luna.servers.libreloom.org" })).toBeNull();
  });

  it("shows the device token after email step-up", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/devices/dev_1/reveal-device-token" && opts?.method === "POST") {
        return { device_token: "7K4M-2Q9X-R8N3-6T5W-1PZH" };
      }
      return {};
    });
    mount();

    expect(await screen.findByTestId("luna-device-status")).toBeTruthy();
    expect(screen.queryByText(/Device ID|Verification code/i)).toBeNull();
    expect(screen.queryByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).toBeNull();
    expect(api.mock.calls.some(([path]) => String(path).includes("/reveal"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Show token" }));
    const section = screen.getByTestId("luna-device-token");
    expect(within(section).getByText("Device token hint")).toBeTruthy();
    expect(within(section).getByText("…1PZH")).toBeTruthy();
    expect(within(section).queryByLabelText(/password/i)).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "Show token" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1/reveal-device-token", {
      method: "POST",
      body: "{}",
      cache: "no-store",
    }));
    expect(await within(section).findByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).toBeTruthy();
    expect(within(section).getByRole("button", { name: /Copy token/i })).toBeTruthy();
    expect(within(section).getByRole("button", { name: /Hide token/i })).toBeTruthy();
  });

  it("asks for an emailed confirmation before revealing a device token", async () => {
    stepUpState.steppedUp = false;
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      return {};
    });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Show token" }));
    const section = screen.getByTestId("luna-device-token");
    expect(within(section).queryByLabelText(/password/i)).toBeNull();
    expect(within(section).getByText(/We'll email a link to confirm this browser/)).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: "Send confirmation email" }));
    expect(await within(section).findByText("o***@example.com")).toBeTruthy();
    expect(startStepUp).toHaveBeenCalledWith();
    expect(api.mock.calls.some(([path]) => String(path).includes("/reveal"))).toBe(false);
    expect(within(section).queryByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).toBeNull();
  });

  it("points at Luna for the full token when only a hint was saved here", async () => {
    api.mockResolvedValue({
      devices: [boundDevice({ can_reveal_device_token: false })],
    });
    mount();

    const section = await screen.findByTestId("luna-device-token");
    expect(within(section).getByText("Device token hint")).toBeTruthy();
    expect(within(section).getByText("…1PZH")).toBeTruthy();
    // Recovery lives in this row, not in the value slot.
    expect(section).toHaveTextContent("The full token is on Luna in");
    expect(section).toHaveTextContent("Settings");
    expect(section).toHaveTextContent("Device token");
    expect(within(section).queryByRole("button", { name: /Show token/i })).toBeNull();
    expect(api.mock.calls.some(([path]) => String(path).includes("/reveal"))).toBe(false);
  });

  it("confirms a reversible Disconnect without exposing a permanent token", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ online: false })] };
      if (path === "/api/v1/devices/dev_1" && opts?.method === "DELETE") return { ok: true };
      return {};
    });
    mount();

    fireEvent.click(within(await screen.findByTestId("luna-device-toolbar")).getByRole("button", { name: /Disconnect/i }));
    const confirm = screen.getByTestId("luna-disconnect-confirm");
    expect(within(confirm).getByText(
      "This disconnects photos from your account. You can pair it again with its device token.",
    )).toBeTruthy();
    expect(api.mock.calls.some(([path]) => String(path).includes("/code"))).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: /Disconnect/i }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1", { method: "DELETE" }));
    expect(refreshMe).toHaveBeenCalled();
  });

  it("keeps payment on when a paying account disconnects with the box unchecked", async () => {
    authState.me = { ...authState.me, has_card: true };
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ online: false })] };
      if (path === "/api/v1/devices/dev_1" && opts?.method === "DELETE") return { ok: true };
      return {};
    });
    mount();

    fireEvent.click(within(await screen.findByTestId("luna-device-toolbar")).getByRole("button", { name: /Disconnect/i }));
    const confirm = screen.getByTestId("luna-disconnect-confirm");
    expect(within(confirm).getByText("Disconnecting photos keeps its offsite backups and payment on.")).toBeTruthy();
    const box = within(confirm).getByRole("checkbox", {
      name: /Also turn off payment and delete this Luna's offsite copies/i,
    });
    expect(box).not.toBeChecked();
    // One destructive button, not two.
    expect(within(confirm).getAllByRole("button", { name: /^Disconnect$/ })).toHaveLength(1);
    fireEvent.click(within(confirm).getByRole("button", { name: /^Disconnect$/ }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1", { method: "DELETE" }));
  });

  it("turns off payment and deletes offsite copies when the checkbox is ticked", async () => {
    authState.me = { ...authState.me, has_card: true };
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ online: false })] };
      if (path === "/api/v1/devices/dev_1" && opts?.method === "DELETE") return { ok: true };
      return {};
    });
    mount();

    fireEvent.click(within(await screen.findByTestId("luna-device-toolbar")).getByRole("button", { name: /Disconnect/i }));
    const confirm = screen.getByTestId("luna-disconnect-confirm");
    fireEvent.click(within(confirm).getByRole("checkbox", {
      name: /Also turn off payment and delete this Luna's offsite copies/i,
    }));
    fireEvent.click(within(confirm).getByRole("button", { name: /^Disconnect$/ }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1", {
      method: "DELETE",
      body: JSON.stringify({ cancel_billing: true }),
    }));
  });

  it("asks for email confirmation before disconnect deletes paid backups", async () => {
    authState.me = { ...authState.me, has_card: true };
    stepUpState.steppedUp = false;
    startStepUp.mockResolvedValue({ sent: true, email: "o***@example.com" });
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ online: false })] };
      return {};
    });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: /Disconnect/i }));
    const confirm = screen.getByTestId("luna-disconnect-confirm");
    fireEvent.click(within(confirm).getByRole("checkbox", {
      name: /Also turn off payment and delete this Luna's offsite copies/i,
    }));
    expect(within(confirm).getByText(/We'll email a link to confirm this browser/)).toBeTruthy();
    expect(within(confirm).queryByRole("button", { name: /^Disconnect$/ })).toBeNull();
    fireEvent.click(within(confirm).getByRole("button", { name: /Send confirmation email/i }));
    expect(await within(confirm).findByText("o***@example.com")).toBeTruthy();
    expect(api.mock.calls.some(([path]) => path === "/api/v1/devices/dev_1")).toBe(false);
  });

  it("keeps a failed Disconnect inside the confirmation", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/devices/dev_1" && opts?.method === "DELETE") {
        throw new Error("Luna Connect could not disconnect this Luna. Try again.");
      }
      return {};
    });
    mount();
    fireEvent.click(within(await screen.findByTestId("luna-device-toolbar")).getByRole("button", { name: /Disconnect/i }));
    const confirm = screen.getByTestId("luna-disconnect-confirm");
    fireEvent.click(within(confirm).getByRole("button", { name: /Disconnect/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not disconnect this Luna/i);
    expect(alert).toHaveClass("text-foreground");
    expect(confirm).toBeInTheDocument();
  });

  it("changes the address from the Luna page", async () => {
    let hostname = "photos.luna.servers.libreloom.org";
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ hostname })] };
      if (path === "/api/v1/devices/dev_1/domain" && opts?.method === "POST") {
        hostname = `${JSON.parse(opts.body).subdomain}.luna.servers.libreloom.org`;
        return { hostname };
      }
      return {};
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /^Change address$/i }));
    const input = screen.getByLabelText(/New address/i);
    fireEvent.change(input, { target: { value: "Kitchen" } });
    const save = within(screen.getByTestId("luna-change-address")).getByRole("button", { name: /^Change address$/i });
    fireEvent.click(save);

    await waitFor(() => {
      expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1/domain", {
        method: "POST",
        body: JSON.stringify({ subdomain: "kitchen" }),
      });
    });
    expect(await screen.findByText(/Address changed to kitchen\.luna\.servers\.libreloom\.org/i)).toBeTruthy();
  });

  it("shows the reason when the new address is refused", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (opts?.method === "POST") throw new Error("That name is already taken.");
      return {};
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /^Change address$/i }));
    fireEvent.change(screen.getByLabelText(/New address/i), { target: { value: "taken" } });
    const save = within(screen.getByTestId("luna-change-address")).getByRole("button", { name: /^Change address$/i });
    fireEvent.click(save);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/already taken/i);
    expect(alert).toHaveClass("text-foreground");
  });

  it("hides Past Lunas when every identity is still linked", async () => {
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/offsite/lunas") {
        return {
          lunas: [
            { luna_id: "l1", name: "Home", linked: true },
            // A before-reset identity of a linked Luna is not a past Luna.
            { luna_id: "l0", name: "Attic", linked: true, before_reset: true },
          ],
        };
      }
      return {};
    });
    mount();
    await screen.findByTestId("luna-device-status");
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/offsite/lunas"));
    await act(async () => {});
    expect(screen.queryByTestId("past-lunas")).toBeNull();
  });

  it("lists unlinked identities in a collapsed Past Lunas section that links to their backups", async () => {
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [] };
      if (path === "/api/v1/offsite/lunas") {
        return {
          lunas: [
            { luna_id: "l1", name: "Home", linked: true },
            { luna_id: "l3", name: "Old box", linked: false, unlinked_at: 1700000000, size: 10 },
            { luna_id: "l4", name: "", linked: false, size: 20 },
            // An unlinked identity from before a reset is listed too: rows are
            // identities, so one past Luna can appear more than once.
            { luna_id: "l5", name: "Attic box", linked: false, before_reset: true, unlinked_at: 1700300000, size: 30 },
          ],
        };
      }
      return {};
    });
    mount();

    const section = await screen.findByTestId("past-lunas");
    const toggle = within(section).getByRole("button", { name: /Past Lunas/ });
    expect(within(section).getByText("3")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The description belongs inside the collapsed body.
    expect(within(section).getByText(/Lunas that are no longer linked/)).not.toBeVisible();
    // The body always exists for aria-controls; hidden rows stay out of the accessibility tree.
    expect(toggle.getAttribute("aria-controls")).toBeTruthy();
    expect(document.getElementById(toggle.getAttribute("aria-controls"))).toBeTruthy();
    expect(within(section).getByText("Old box")).not.toBeVisible();
    expect(within(section).queryByRole("link", { name: "View backups" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(section).getByText(/Lunas that are no longer linked/)).toBeVisible();
    expect(within(section).getByText("Old box")).toBeVisible();
    expect(within(section).getByText("Attic box")).toBeVisible();
    expect(within(section).getByText("Luna")).toBeVisible();
    expect(within(section).getByText("Earlier setup")).toBeVisible();
    expect(within(section).getByText(formatWhen(1700000000))).toBeVisible();
    expect(within(section).getByText(formatWhen(1700300000))).toBeVisible();
    // A blank name with no dates keeps a single short row.
    expect(within(screen.getByTestId("past-luna-l4")).queryByText("Unlinked")).toBeNull();
    const links = within(section).getAllByRole("link", { name: "View backups" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/backups?luna=l3",
      "/backups?luna=l4",
      "/backups?luna=l5",
    ]);
  });

  it("lists an unlinked identity from before a reset on its own", async () => {
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [] };
      if (path === "/api/v1/offsite/lunas") {
        return { lunas: [{ luna_id: "l0", name: "Attic", linked: false, before_reset: true }] };
      }
      return {};
    });
    mount();

    const section = await screen.findByTestId("past-lunas");
    fireEvent.click(within(section).getByRole("button", { name: /Past Lunas/ }));
    expect(within(section).getByText("Attic")).toBeVisible();
    expect(within(section).getByText("Earlier setup")).toBeVisible();
  });

  it("keeps a failed Past Lunas request quiet and the section hidden", async () => {
    api.mockImplementation(async (path) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/offsite/lunas") throw new Error("Offsite storage could not list your Lunas.");
      return {};
    });
    mount();

    await screen.findByTestId("luna-device-status");
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/offsite/lunas"));
    await act(async () => {});
    expect(screen.queryByTestId("past-lunas")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers to pair this Luna again while it is bound", async () => {
    api.mockResolvedValue({ devices: [boundDevice()] });
    mount();

    expect(await screen.findByTestId("luna-device-status")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair this Luna again" })).toBeTruthy();
  });

  it("offers to refresh a reopened pairing window", async () => {
    api.mockResolvedValue({
      devices: [boundDevice({ state: "pairing", online: false, pairing_id: "pair_3", pairing_reopen: true })],
    });
    mount();

    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pair this Luna again" })).toBeTruthy();
    expect(
      within(screen.getByTestId("luna-device-toolbar")).getByRole("button", { name: "Cancel pairing" }),
    ).toBeTruthy();
  });

  it("does not offer to pair again during a first-time pairing window", async () => {
    api.mockResolvedValue({
      devices: [boundDevice({ state: "pairing", online: false, pairing_id: "pair_4", pairing_reopen: false })],
    });
    mount();

    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pair this Luna again" })).toBeNull();
  });

  it.each(["revoked", "unbound"])("does not offer to pair this Luna again while it is %s", async (state) => {
    api.mockResolvedValue({ devices: [boundDevice({ state, hostname: null, online: false })] });
    mount();

    expect(await screen.findByTestId("luna-device-status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pair this Luna again" })).toBeNull();
  });

  it("opens an email step-up before pairing this Luna again", async () => {
    stepUpState.steppedUp = false;
    api.mockResolvedValue({ devices: [boundDevice()] });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
    const form = screen.getByTestId("luna-reopen-form");
    expect(within(form).getByText(/We'll email a link to confirm this browser before pairing this Luna again/)).toBeTruthy();
    expect(within(form).queryByLabelText(/password/i)).toBeNull();
    // The after-a-restore reason is one step in, not a second paragraph.
    expect(within(form).queryByText(/restore from backup/i)).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "More about this" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/restore from backup/i);
    expect(within(form).getByRole("button", { name: "Send confirmation email" })).toBeTruthy();
    // The trigger stays mounted and is disabled in place.
    expect(
      within(screen.getByTestId("luna-device-toolbar")).getByRole("button", { name: "Pair this Luna again" }),
    ).toBeDisabled();
  });

  it("does not reopen pairing before this browser is confirmed", async () => {
    stepUpState.steppedUp = false;
    api.mockResolvedValue({ devices: [boundDevice()] });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
    const form = screen.getByTestId("luna-reopen-form");
    expect(within(form).queryByRole("button", { name: "Pair this Luna again" })).toBeNull();
    expect(within(form).getByRole("button", { name: "Send confirmation email" })).toBeTruthy();
    expect(api.mock.calls.some(([path]) => String(path).endsWith("/reopen-pairing"))).toBe(false);
  });

  it("reopens pairing after email step-up and says Luna pairs on its own within ten minutes", async () => {
    let current = boundDevice();
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [current] };
      if (path === "/api/v1/devices/dev_1/reopen-pairing" && opts?.method === "POST") {
        current = boundDevice({
          state: "pairing",
          online: false,
          pairing_id: "pair_2",
          pairing_reopen: true,
        });
        return { pairing_id: "pair_2" };
      }
      return {};
    });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
    const form = screen.getByTestId("luna-reopen-form");
    fireEvent.click(within(form).getByRole("button", { name: "Pair this Luna again" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1/reopen-pairing", {
      method: "POST",
      body: "{}",
      cache: "no-store",
    }));
    expect(await screen.findByText("Pairing reopened. Your Luna pairs on its own within ten minutes.")).toBeTruthy();
    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.queryByTestId("luna-reopen-form")).toBeNull();
  });

  it("replaces the reopen promise with a closed notice when the window lapses unclaimed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let current = boundDevice();
      api.mockImplementation(async (path, opts) => {
        if (path === "/api/v1/account/devices") return { devices: [current] };
        if (path === "/api/v1/devices/dev_1/reopen-pairing" && opts?.method === "POST") {
          current = boundDevice({
            state: "pairing",
            hostname: null,
            online: false,
            pairing_id: "pair_2",
            pairing_reopen: true,
          });
          return { pairing_id: "pair_2" };
        }
        return {};
      });
      mount();

      fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
      const form = screen.getByTestId("luna-reopen-form");
      fireEvent.click(within(form).getByRole("button", { name: "Pair this Luna again" }));
      expect(await screen.findByText("Pairing reopened. Your Luna pairs on its own within ten minutes.")).toBeTruthy();

      // The Devices list closes a lapsed reopen back to bound, and the Luna
      // never claimed it, so it is offline and needs a new window.
      current = boundDevice({ online: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });

      expect(await screen.findByText("Pairing closed. Turn Luna on, connect it to the internet, then pair it again.")).toBeTruthy();
      expect(screen.queryByText(/Pairing reopened/)).toBeNull();

      // Opening a new window drops the closed notice.
      fireEvent.click(screen.getByRole("button", { name: "Pair this Luna again" }));
      expect(screen.getByTestId("luna-reopen-form")).toBeTruthy();
      expect(screen.queryByText("Pairing closed. Turn Luna on, connect it to the internet, then pair it again.")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the reopen promise once the Luna claims the window", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let current = boundDevice();
      api.mockImplementation(async (path, opts) => {
        if (path === "/api/v1/account/devices") return { devices: [current] };
        if (path === "/api/v1/devices/dev_1/reopen-pairing" && opts?.method === "POST") {
          current = boundDevice({
            state: "pairing",
            hostname: null,
            online: false,
            pairing_id: "pair_2",
            pairing_reopen: true,
          });
          return { pairing_id: "pair_2" };
        }
        return {};
      });
      mount();

      fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
      const form = screen.getByTestId("luna-reopen-form");
      fireEvent.click(within(form).getByRole("button", { name: "Pair this Luna again" }));
      expect(await screen.findByText("Pairing reopened. Your Luna pairs on its own within ten minutes.")).toBeTruthy();

      // A Luna that claimed the window comes back bound and online.
      current = boundDevice({ online: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });

      await waitFor(() => expect(screen.queryByText(/Pairing reopened/)).toBeNull());
      expect(screen.queryByText("Pairing closed. Pair this Luna again.")).toBeNull();
      expect(await screen.findByText("Online")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a refused reopen answer inside the reopen form's card", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice()] };
      if (path === "/api/v1/devices/dev_1/reopen-pairing" && opts?.method === "POST") {
        const err = new Error("Luna Connect did not reopen pairing. Try again.");
        err.status = 403;
        throw err;
      }
      return {};
    });
    mount();

    fireEvent.click(await screen.findByRole("button", { name: "Pair this Luna again" }));
    const form = screen.getByTestId("luna-reopen-form");
    fireEvent.click(within(form).getByRole("button", { name: "Pair this Luna again" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Luna Connect did not reopen pairing. Try again.");
    expect(alert).toHaveClass("text-foreground");
    expect(screen.getByTestId("luna-reopen-form")).toBeTruthy();
    expect(screen.queryByText(/Pairing reopened/)).toBeNull();
  });

  it("keeps the revoked flow on Reconnect and never reopens pairing", async () => {
    api.mockImplementation(async (path, opts) => {
      if (path === "/api/v1/account/devices") return { devices: [boundDevice({ state: "revoked", online: false })] };
      if (path === "/api/v1/devices/dev_1/recover" && opts?.method === "POST") return { pairing_id: "pair_1" };
      return {};
    });
    mount();

    expect(await screen.findByText("Reconnect required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pair this Luna again" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    const form = screen.getByTestId("luna-recover-form");
    fireEvent.click(within(form).getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/v1/devices/dev_1/recover", {
      method: "POST",
      body: "{}",
      cache: "no-store",
    }));
    expect(api.mock.calls.some(([path]) => String(path).endsWith("/reopen-pairing"))).toBe(false);
  });

  it("shows a needs_reconnect Luna as waiting to reconnect, not online, with reopen pairing", async () => {
    api.mockResolvedValue({
      devices: [boundDevice({ online: false, needs_reconnect: true })],
    });
    mount();

    expect(await screen.findByText("Waiting to reconnect")).toBeTruthy();
    // Never online, never "connected", for a Luna that cannot authenticate.
    expect(screen.queryByText("Online")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByText(/This Luna is connected to your account/i)).toBeNull();
    expect(screen.queryByText(/connected to your account/i)).toBeNull();
    expect(screen.getByText("Luna has not reconnected yet. Pair it again when Luna is ready.")).toBeTruthy();
    // Reopen pairing stays available; there is no open window to cancel.
    const toolbar = screen.getByTestId("luna-device-toolbar");
    expect(within(toolbar).getByRole("button", { name: "Reopen pairing" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel pairing" })).toBeNull();
    expect(screen.queryByText("Pairing")).toBeNull();
  });

  it("does not show waiting-to-reconnect for a healthy bound Luna", async () => {
    api.mockResolvedValue({ devices: [boundDevice({ online: true, needs_reconnect: false })] });
    mount();

    expect(await screen.findByText("Online")).toBeTruthy();
    // The dot carries the state color; the label stays in the foreground color.
    const status = screen.getByTestId("luna-device-status");
    expect(status.querySelector(".bg-success")).toBeTruthy();
    expect(status).not.toHaveClass("text-success");
    expect(screen.getByText("Online")).not.toHaveClass("text-success");
    expect(screen.getByText(/This Luna is connected to your account/i)).toBeTruthy();
    expect(screen.queryByText("Waiting to reconnect")).toBeNull();
    expect(screen.queryByText("Luna has not reconnected yet. Pair it again when Luna is ready.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reopen pairing" })).toBeNull();
  });

  it("keeps pairing-state cancel for a live reopen window, not waiting-to-reconnect", async () => {
    api.mockResolvedValue({
      devices: [
        boundDevice({ state: "pairing", online: false, pairing_id: "pair_7", pairing_reopen: true, needs_reconnect: false }),
      ],
    });
    mount();

    expect(await screen.findByText("Pairing")).toBeTruthy();
    expect(screen.queryByText("Waiting to reconnect")).toBeNull();
    expect(within(screen.getByTestId("luna-device-toolbar")).getByRole("button", { name: "Cancel pairing" })).toBeTruthy();
  });
});
