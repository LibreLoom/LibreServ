import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

const { toCanvas } = vi.hoisted(() => ({ toCanvas: vi.fn() }));
vi.mock("qrcode", () => ({ toCanvas: (...args) => toCanvas(...args) }));

import DevicesCategory, {
  DESKTOP_APP_DOWNLOAD_URL,
  MOBILE_APP_DOWNLOAD_URL,
} from "./DevicesCategory.jsx";
import { encodePairing } from "../../../lib/pairing.js";
import { forgetDeviceCodesExcept, rememberDeviceCode } from "../../../lib/deviceCodes.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** @param {{ devices?: any[], devicesError?: boolean, usage?: Record<string, any[]>, onCreate?: (body: any) => Response, onSignOut?: () => Response }} [options] */
function stubFetch({ devices = [], devicesError = false, usage = {}, onCreate, onSignOut } = {}) {
  const fetchMock = vi.fn(async (url, init = {}) => {
    const path = String(url);
    const method = init.method || "GET";
    if (path === "/api/v1/network/addresses") {
      return json({
        remote: null,
        local: [{ host: "luna.local", url: "http://luna.local" }],
        lan_blocked: false,
      });
    }
    if (path === "/api/v1/device-tokens" && method === "GET") {
      if (devicesError) return json({ error: "Couldn't load your devices." }, 500);
      return json(devices);
    }
    if (path === "/api/v1/device-tokens" && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      if (onCreate) return onCreate(body);
      return json({
        id: "t-issued",
        name: body.name,
        created_at: 1,
        last_used_at: 0,
        files: body.files !== false,
        manage_other_apps: Boolean(body.manage_other_apps),
        connecting: Boolean(body.enroll),
        needs_reconnect: false,
        rotatable: body.enroll ? true : body.rotate !== false,
        last_location: "",
        token: "code-123",
      });
    }
    if (path === "/api/v1/auth/revoke-devices" && method === "POST") {
      if (onSignOut) return onSignOut();
      return json({ ok: true });
    }
    const usageMatch = path.match(/^\/api\/v1\/device-tokens\/([^/]+)\/usage(?:\?.*)?$/);
    if (usageMatch && method === "GET") return json(usage[usageMatch[1]] ?? []);
    if (path.startsWith("/api/v1/device-tokens/") && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function todayAt(hours, minutes) {
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  return Math.floor(date.getTime() / 1000);
}

function yesterdayAt(hours, minutes) {
  const date = new Date();
  date.setDate(date.getDate() - 1);
  date.setHours(hours, minutes, 0, 0);
  return Math.floor(date.getTime() / 1000);
}

/** @param {string | { pathname: string, hash?: string, state?: any }} [entry] */
function renderDevices(entry = "/settings#devices") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <DevicesCategory />
        </MemoryRouter>
      </QueryClientProvider>
    </ToastProvider>,
  );
}

describe("DevicesCategory", () => {
  beforeEach(() => {
    toCanvas.mockReset();
    toCanvas.mockResolvedValue(undefined);
    try {
      window.sessionStorage.clear();
    } catch {
      // no storage in this environment
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the lead-in, Add a device, downloads, idle note, and device rows", async () => {
    const at = todayAt(14, 20);
    stubFetch({
      devices: [
        { id: "t1", name: "Kitchen Mac", last_used_at: at, last_location: "Mumbai, India", connecting: false, needs_reconnect: false },
        { id: "t2", name: "Sam's phone", last_used_at: at, last_location: "your home network", connecting: false, needs_reconnect: false },
      ],
    });
    renderDevices();

    expect(await screen.findByText("Kitchen Mac")).toBeInTheDocument();
    expect(screen.getByText("Back up photos and contacts from your phone, and backup & sync files with your computer.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a device" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Download the Luna app for Android/i })).toHaveAttribute("href", MOBILE_APP_DOWNLOAD_URL);
    expect(screen.getByRole("link", { name: /Download Luna Desktop/i })).toHaveAttribute("href", DESKTOP_APP_DOWNLOAD_URL);
    expect(screen.getByText("It stays active until you disconnect it, or until 90 days pass without it being used.")).toBeInTheDocument();

    expect(screen.getByText("Last used today at 14:20 from Mumbai, India")).toBeInTheDocument();
    expect(screen.getByText("Last used today at 14:20 from your home network")).toBeInTheDocument();
    expect(screen.getAllByText("Connected")).toHaveLength(2);
    expect(screen.queryByText("Files")).toBeNull();
    expect(screen.queryByText("Manage other apps")).toBeNull();
  });

  it("shows a connecting device's QR, code, note, and Cancel", async () => {
    rememberDeviceCode("t-connect", "code-123");
    const fetchMock = stubFetch({
      devices: [{
        id: "t-connect",
        name: "New phone",
        last_used_at: 0,
        last_location: "",
        connecting: true,
        needs_reconnect: false,
      }],
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("Connecting...")).toBeInTheDocument();
    expect(screen.getByText("This code works for 15 minutes.")).toBeInTheDocument();
    expect(screen.getByDisplayValue("code-123")).toBeInTheDocument();
    await waitFor(() => expect(toCanvas).toHaveBeenCalled());
    const [, payload] = toCanvas.mock.calls[0];
    expect(payload).toBe(encodePairing(window.location.origin, "code-123"));

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(
        ([url, init]) => String(url) === "/api/v1/device-tokens/t-connect" && init?.method === "DELETE",
      )).toBe(true);
    });
  });

  it("shows Connecting... and Cancel without a phone QR for a handoff or advanced code", async () => {
    stubFetch({
      devices: [{
        id: "t-pending",
        name: "Luna Desktop",
        last_used_at: 0,
        last_location: "",
        connecting: true,
        needs_reconnect: false,
      }],
    });
    renderDevices();

    expect(await screen.findByText("Connecting...")).toBeInTheDocument();
    expect(screen.getByText("If it didn't connect, cancel and add it again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByText("This code works for 15 minutes.")).toBeNull();
    expect(screen.queryByLabelText("QR code for Luna address and code")).toBeNull();
  });

  it("shows a broken device's sign-in message and opens Reconnect without the Advanced path", async () => {
    stubFetch({
      devices: [{
        id: "t3",
        name: "Old phone",
        last_used_at: todayAt(9, 5),
        last_location: "Mumbai, India",
        connecting: false,
        needs_reconnect: true,
      }],
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("This app needs to sign in again.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reconnect" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a device" });
    expect(within(dialog).getByRole("button", { name: /Show a code to scan with the Luna app\./ })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Log into Luna Desktop/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Advanced" })).toBeNull();
    expect(within(dialog).queryByText("Other app or script")).toBeNull();
  });

  it("disables Add a device while the device list fails to load", async () => {
    stubFetch({ devicesError: true });
    renderDevices();

    const add = screen.getByRole("button", { name: "Add a device" });
    expect(add).toBeDisabled();
    expect(await screen.findByText("Couldn't load your devices.")).toBeInTheDocument();
    expect(add).toBeDisabled();
  });

  it("uses an unknown location when last_used_at is set without a location", async () => {
    stubFetch({
      devices: [{
        id: "t1",
        name: "Kitchen Mac",
        last_used_at: todayAt(14, 20),
        last_location: "",
        connecting: false,
        needs_reconnect: false,
      }],
    });
    renderDevices();

    expect(await screen.findByText("Last used today at 14:20 from an unknown location")).toBeInTheDocument();
  });

  it("updates day labels after midnight while the page stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 0, 1, 23, 55, 0));
      const usedAt = Math.floor(new Date(2026, 0, 1, 23, 50, 0).getTime() / 1000);
      stubFetch({
        devices: [{
          id: "t1",
          name: "Kitchen Mac",
          last_used_at: usedAt,
          last_location: "Mumbai, India",
          connecting: false,
          needs_reconnect: false,
        }],
      });
      renderDevices();

      expect(await screen.findByText("Last used today at 23:50 from Mumbai, India")).toBeInTheDocument();
      vi.setSystemTime(new Date(2026, 0, 2, 0, 1, 0));
      act(() => {
        vi.advanceTimersByTime(60000);
      });
      expect(await screen.findByText("Last used yesterday at 23:50 from Mumbai, India")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows at most five coarse activity entries, dropping unknown categories before the cap", async () => {
    const at = todayAt(14, 20);
    const yesterday = yesterdayAt(14, 20);
    const fetchMock = stubFetch({
      devices: [{
        id: "t1",
        name: "Kitchen Mac",
        last_used_at: at,
        last_location: "Mumbai, India",
        connecting: false,
        needs_reconnect: false,
      }],
      usage: {
        t1: [
          { category: "Backed up photos", location: "Mumbai, India", used_at: at },
          { category: "Backed up files", location: "your home network", used_at: at - 60 },
          { category: "Opened files", location: "Mumbai, India", used_at: at - 120 },
          { category: "Backed up photos", location: "Mumbai, India", used_at: at - 180 },
          { category: "Set up another app", location: "Mumbai, India", used_at: yesterday },
          { category: "Backed up files", location: "Mumbai, India", used_at: yesterday - 86400 },
          { category: "Drives check", location: "Mumbai, India", used_at: at + 60 },
        ],
      },
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("Kitchen Mac")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show activity for Kitchen Mac" }));

    expect(await screen.findByText("Today at 14:20: Backed up photos, from Mumbai, India")).toBeInTheDocument();
    expect(screen.getByText("Today at 14:19: Backed up files, from your home network")).toBeInTheDocument();
    expect(screen.getByText("Yesterday at 14:20: Set up another app, from Mumbai, India")).toBeInTheDocument();
    expect(screen.getAllByText(/^(?:Today|Yesterday) at \d\d:\d\d:/)).toHaveLength(5);
    expect(screen.queryByText(/Drives check/)).toBeNull();
    expect(screen.getByRole("button", { name: "Hide activity for Kitchen Mac" })).toHaveAttribute("aria-expanded", "true");
    const usageCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).startsWith("/api/v1/device-tokens/t1/usage") && (init?.method || "GET") === "GET",
    );
    expect(String(usageCall[0])).toContain("tz_offset_minutes=");
  });

  it("asks before disconnecting a device", async () => {
    const fetchMock = stubFetch({
      devices: [{
        id: "t1",
        name: "Kitchen Mac",
        last_used_at: todayAt(14, 20),
        last_location: "Mumbai, India",
        connecting: false,
        needs_reconnect: false,
      }],
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("Kitchen Mac")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Disconnect Kitchen Mac" }));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect Kitchen Mac?" });
    expect(within(dialog).getByText("It won't be able to access Luna until you add it again.")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(
        ([url, init]) => String(url) === "/api/v1/device-tokens/t1" && init?.method === "DELETE",
      )).toBe(true);
    });
  });

  it("prunes a code whose device never appears in the settled list", async () => {
    const fetchMock = stubFetch({
      devices: [],
      onCreate: (body) => json({
        id: "t-ghost",
        name: body.name,
        created_at: 1,
        last_used_at: 0,
        files: true,
        manage_other_apps: false,
        connecting: true,
        needs_reconnect: false,
        rotatable: true,
        last_location: "",
        token: "ghost-code",
      }),
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("No devices yet.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a device" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a device" });
    await user.click(within(dialog).getByRole("button", { name: /Show a code to scan with the Luna app\./ }));
    expect(await screen.findByDisplayValue("ghost-code")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.sessionStorage.getItem("luna-device-code:t-ghost")).toBeNull();
    });
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === "/api/v1/device-tokens" && (init?.method || "GET") === "GET",
      ).length).toBeGreaterThan(1);
    });
  });

  it("drops expired saved codes even for a still-connecting id", () => {
    rememberDeviceCode("t-live", "live-code");
    const raw = window.sessionStorage.getItem("luna-device-code:t-live");
    const saved = JSON.parse(raw);
    window.sessionStorage.setItem("luna-device-code:t-live", JSON.stringify({
      ...saved,
      expires_at: Date.now() - 1,
    }));
    forgetDeviceCodesExcept(["t-live"]);
    expect(window.sessionStorage.getItem("luna-device-code:t-live")).toBeNull();
  });

  it("signs out all apps and devices from Devices", async () => {
    const fetchMock = stubFetch({
      devices: [{
        id: "t1",
        name: "Kitchen Mac",
        last_used_at: todayAt(14, 20),
        last_location: "Mumbai, India",
        connecting: false,
        needs_reconnect: false,
      }],
    });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("Kitchen Mac")).toBeInTheDocument();
    expect(screen.getByText("Stops every app and device from working. Each one then needs a new code.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Sign out all apps and devices" }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(
        ([url, init]) => String(url) === "/api/v1/auth/revoke-devices" && init?.method === "POST",
      )).toBe(true);
    });
  });

  it("opens Add a device from the button and from a navigation intent", async () => {
    stubFetch({ devices: [] });
    const user = userEvent.setup();
    renderDevices();

    expect(await screen.findByText("No devices yet.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add a device" }));
    expect(await screen.findByRole("dialog", { name: "Add a device" })).toBeInTheDocument();
  });

  it("opens Add a device straight away when the dashboard asks for it", async () => {
    stubFetch({ devices: [] });
    renderDevices({ pathname: "/settings", hash: "#devices", state: { openAddDevice: true } });
    expect(await screen.findByRole("dialog", { name: "Add a device" })).toBeInTheDocument();
  });
});
