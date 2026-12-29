import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

const { openPairingLink, toCanvas } = vi.hoisted(() => ({
  openPairingLink: vi.fn(),
  toCanvas: vi.fn(),
}));
vi.mock("qrcode", () => ({ toCanvas: (...args) => toCanvas(...args) }));
vi.mock("../../../lib/pairing.js", async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, openPairingLink: (...args) => openPairingLink(...args) };
});

import DevicesAddModal from "./DevicesAddModal.jsx";
import { encodePairing } from "../../../lib/pairing.js";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** @param {{ onCreate?: (body: any) => Response, addresses?: any }} [options] */
function stubApi({ onCreate, addresses } = {}) {
  const fetchMock = vi.fn(async (url, init = {}) => {
    const path = String(url);
    const method = init.method || "GET";
    if (path === "/api/v1/network/addresses") {
      return json(addresses || {
        remote: null,
        local: [{ host: "luna.local", url: "http://luna.local" }],
        lan_blocked: false,
      });
    }
    if (path === "/api/v1/device-tokens" && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      if (onCreate) return onCreate(body);
      return json({
        id: "t1",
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
    if (method === "DELETE" && path.startsWith("/api/v1/device-tokens/")) {
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** @param {{ onClose?: () => void, reconnectName?: string, devices?: any[], devicesLoaded?: boolean, onIssued?: (device: any, code: string) => void, onDiscarded?: (id: string) => void }} [props] */
function renderModal(props = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onClose = props.onClose || vi.fn();
  const ui = (next) => (
    <ToastProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DevicesAddModal open onClose={onClose} {...next} />
        </MemoryRouter>
      </QueryClientProvider>
    </ToastProvider>
  );
  let current = { devicesLoaded: true, ...props };
  const result = render(ui(current));
  function rerenderModal(next = {}) {
    current = { ...current, ...next };
    result.rerender(ui(current));
  }
  return { ...result, rerenderModal, onClose };
}

async function enabledButton(name) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

describe("DevicesAddModal", () => {
  beforeEach(() => {
    openPairingLink.mockReset();
    toCanvas.mockReset();
    toCanvas.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows Phone and Computer steps with Advanced closed", async () => {
    stubApi();
    renderModal();

    expect(await screen.findByRole("dialog", { name: "Add a device" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Show a code to scan with the Luna app\./ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Log into Luna Desktop/ })).toBeInTheDocument();
    expect(screen.getByText("Connect Luna Desktop on this computer.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute("aria-expanded", "false");
  });

  it("creates an enrollment code for a phone and shows the QR and code", async () => {
    const fetchMock = stubApi();
    const onIssued = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderModal({ onIssued, onClose });

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));

    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();
    expect(screen.getByLabelText("QR code for Luna address and code")).toBeInTheDocument();
    expect(screen.getByDisplayValue("code-123")).toBeInTheDocument();

    const createCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    );
    expect(JSON.parse(createCall[1].body)).toEqual({ name: "Phone", enroll: true });
    expect(onIssued).toHaveBeenCalledWith(expect.objectContaining({ id: "t1" }), "code-123");

    await waitFor(() => expect(toCanvas).toHaveBeenCalled());
    const [, payload] = toCanvas.mock.calls[0];
    expect(payload).toBe(encodePairing(window.location.origin, "code-123"));

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(
        ([url, init]) => String(url) === "/api/v1/device-tokens/t1" && init?.method === "DELETE",
      )).toBe(true);
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("shows the address for manual entry when the QR cannot be drawn", async () => {
    stubApi();
    toCanvas.mockRejectedValueOnce(new Error("no canvas"));
    const user = userEvent.setup();
    renderModal();

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));

    expect(await screen.findByText("Could not draw the QR code. Copy the code instead.")).toBeInTheDocument();
    expect(screen.getByLabelText("Luna address")).toHaveValue(window.location.origin);
    expect(screen.getByLabelText("Code")).toHaveValue("code-123");
  });

  it("hands a computer code to Luna Desktop through luna://pair", async () => {
    const fetchMock = stubApi();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderModal({ onClose });

    await user.click(await enabledButton(/Log into Luna Desktop/));

    await waitFor(() => {
      expect(openPairingLink).toHaveBeenCalledWith(encodePairing(window.location.origin, "code-123"));
    });
    const createCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    );
    expect(JSON.parse(createCall[1].body)).toEqual({ name: "Luna Desktop", enroll: true });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("creates a static advanced token for another app with its chosen scopes", async () => {
    const fetchMock = stubApi();
    const onIssued = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderModal({ onIssued, onClose });

    await user.click(await screen.findByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute("aria-expanded", "true");
    await user.type(screen.getByLabelText("Name"), "Kitchen script");

    const files = screen.getByRole("switch", { name: "Files" });
    const manage = screen.getByRole("switch", { name: "Manage other apps" });
    expect(files).toHaveAttribute("aria-checked", "true");
    expect(manage).toHaveAttribute("aria-checked", "false");

    await user.click(manage);
    await user.click(await enabledButton("Create code"));

    expect(await screen.findByText("It stays active until you disconnect it, or until 90 days pass without it being used.")).toBeInTheDocument();
    expect(screen.queryByText("This code works for 15 minutes.")).toBeNull();
    expect(screen.getByLabelText("Luna address")).toHaveValue(window.location.origin);
    expect(screen.getByLabelText("Code")).toHaveValue("code-123");
    expect(screen.queryByLabelText("QR code for Luna address and code")).toBeNull();

    const createCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    );
    expect(JSON.parse(createCall[1].body)).toEqual({
      name: "Kitchen script",
      rotate: false,
      files: true,
      manage_other_apps: true,
    });
    expect(onIssued).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url).startsWith("/api/v1/device-tokens/") && init?.method === "DELETE",
    )).toBe(false);
  });

  it("hides the Advanced creation path during Reconnect", async () => {
    stubApi();
    renderModal({
      reconnectName: "Old phone",
      devices: [{ id: "t-broken", name: "Old phone", connecting: false, needs_reconnect: true }],
    });

    expect(await screen.findByRole("dialog", { name: "Add a device" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Show a code to scan with the Luna app\./ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Log into Luna Desktop/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Advanced" })).toBeNull();
    expect(screen.queryByText("Other app or script")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create code" })).toBeNull();
  });

  it("refuses a blank name inside the dialog", async () => {
    const fetchMock = stubApi();
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByRole("button", { name: "Advanced" }));
    await user.click(await enabledButton("Create code"));

    expect(await screen.findByText("Give this device a name between 1 and 80 characters.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    )).toBe(false);
  });

  it("shows a create failure inside the dialog", async () => {
    stubApi({ onCreate: () => json({ error: "Couldn't make the code." }, 500) });
    const user = userEvent.setup();
    renderModal();

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));
    expect(await screen.findByText("Couldn't make the code.")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Add a device" })).toBeInTheDocument();
  });

  it("uses the remote address when LAN access is blocked", async () => {
    stubApi({
      addresses: {
        remote: { host: "kitchen.luna.servers.libreloom.org", url: "https://kitchen.luna.servers.libreloom.org" },
        local: [],
        lan_blocked: true,
      },
    });
    const user = userEvent.setup();
    renderModal();

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));
    await waitFor(() => expect(toCanvas).toHaveBeenCalled());
    const [, payload] = toCanvas.mock.calls[0];
    expect(payload).toBe(encodePairing("https://kitchen.luna.servers.libreloom.org", "code-123"));
  });

  it("closes when a redeemed code rotates to a new id and does not cancel the connected chain", async () => {
    const fetchMock = stubApi({
      onCreate: (body) => json({
        id: "t-issued",
        name: body.name,
        created_at: 1,
        last_used_at: 0,
        files: true,
        manage_other_apps: false,
        connecting: true,
        needs_reconnect: false,
        last_location: "",
        token: "code-123",
      }),
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { rerenderModal } = renderModal({ devices: [], onClose });

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));
    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();

    rerenderModal({
      devices: [{ id: "t-issued", name: "Phone", connecting: true, needs_reconnect: false }],
    });
    rerenderModal({
      devices: [{ id: "t-rotated", name: "Phone", connecting: false, needs_reconnect: false }],
    });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url).startsWith("/api/v1/device-tokens/") && init?.method === "DELETE",
    )).toBe(false);
  });

  it("closes a reconnect flow when its rotated row appears and never cancels it", async () => {
    const fetchMock = stubApi({
      onCreate: (body) => json({
        id: "t-issued",
        name: body.name,
        created_at: 1,
        last_used_at: 0,
        files: true,
        manage_other_apps: false,
        connecting: true,
        needs_reconnect: false,
        last_location: "",
        token: "code-123",
      }),
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { rerenderModal } = renderModal({
      devices: [{ id: "t-broken", name: "Old phone", connecting: false, needs_reconnect: true }],
      reconnectName: "Old phone",
      onClose,
    });

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));
    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();

    rerenderModal({
      devices: [
        { id: "t-issued", name: "Old phone", connecting: true, needs_reconnect: false },
        { id: "t-broken", name: "Old phone", connecting: false, needs_reconnect: true },
      ],
    });
    rerenderModal({
      devices: [{ id: "t-rotated", name: "Old phone", connecting: false, needs_reconnect: false }],
    });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url).startsWith("/api/v1/device-tokens/") && init?.method === "DELETE",
    )).toBe(false);
  });

  it("waits for devices to load and does not complete on an existing same-name device", async () => {
    const fetchMock = stubApi({
      onCreate: (body) => json({
        id: "t-issued",
        name: body.name,
        created_at: 10,
        last_used_at: 0,
        files: true,
        manage_other_apps: false,
        connecting: true,
        needs_reconnect: false,
        rotatable: true,
        last_location: "",
        token: "code-123",
      }),
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    const existing = [{ id: "t-old", name: "Phone", created_at: 1, connecting: false, needs_reconnect: false }];
    const { rerenderModal } = renderModal({ devices: existing, devicesLoaded: false, onClose });

    const phone = await screen.findByRole("button", { name: /Show a code to scan with the Luna app\./ });
    await waitFor(() => expect(phone).toBeDisabled());
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    )).toBe(false);

    rerenderModal({ devicesLoaded: true });
    await waitFor(() => expect(phone).toBeEnabled());
    await user.click(phone);
    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();
    rerenderModal({ devices: existing });
    await waitFor(() => expect(screen.getByText("This code works for 15 minutes.")).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not complete on a newly listed same-name device when the issued row was never connecting", async () => {
    stubApi({
      onCreate: (body) => json({
        id: "t-issued",
        name: body.name,
        created_at: 10,
        last_used_at: 0,
        files: true,
        manage_other_apps: false,
        connecting: true,
        needs_reconnect: false,
        rotatable: true,
        last_location: "",
        token: "code-123",
      }),
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { rerenderModal } = renderModal({ devices: [], onClose });

    await user.click(await enabledButton(/Show a code to scan with the Luna app\./));
    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();
    rerenderModal({
      devices: [{ id: "t-other", name: "Phone", created_at: 20, connecting: false, needs_reconnect: false }],
    });
    await waitFor(() => expect(screen.getByText("This code works for 15 minutes.")).toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("two concurrent Add flows with the same name do not close each other", async () => {
    let created = 0;
    stubApi({
      onCreate: (body) => {
        created += 1;
        const suffix = created === 1 ? "a" : "b";
        return json({
          id: `t-${suffix}`,
          name: body.name,
          created_at: 10 + created,
          last_used_at: 0,
          files: true,
          manage_other_apps: false,
          connecting: true,
          needs_reconnect: false,
          rotatable: true,
          last_location: "",
          token: `code-${suffix}`,
        });
      },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const ui = (devices) => (
      <ToastProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <DevicesAddModal open onClose={onCloseA} devices={devices} devicesLoaded />
            <DevicesAddModal open onClose={onCloseB} devices={devices} devicesLoaded />
          </MemoryRouter>
        </QueryClientProvider>
      </ToastProvider>
    );
    const user = userEvent.setup();
    const result = render(ui([]));
    const buttons = await screen.findAllByRole("button", { name: /Show a code to scan with the Luna app\./ });
    await waitFor(() => expect(buttons[0]).toBeEnabled());
    await waitFor(() => expect(buttons[1]).toBeEnabled());

    await user.click(buttons[0]);
    expect(await screen.findByDisplayValue("code-a")).toBeInTheDocument();
    await user.click(buttons[1]);
    expect(await screen.findByDisplayValue("code-b")).toBeInTheDocument();

    result.rerender(ui([
      { id: "t-a", name: "Phone", created_at: 11, connecting: true, needs_reconnect: false },
      { id: "t-b", name: "Phone", created_at: 12, connecting: true, needs_reconnect: false },
    ]));
    result.rerender(ui([
      { id: "t-a2", name: "Phone", created_at: 20, connecting: false, needs_reconnect: false },
      { id: "t-b", name: "Phone", created_at: 12, connecting: true, needs_reconnect: false },
    ]));

    await waitFor(() => expect(onCloseA).toHaveBeenCalled());
    expect(onCloseB).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("code-b")).toBeInTheDocument();
  });

  it("does not persist injected codes for computer or advanced flows", async () => {
    stubApi();
    const onIssued = vi.fn();
    const user = userEvent.setup();
    renderModal({ onIssued });

    await user.click(await enabledButton(/Log into Luna Desktop/));
    await waitFor(() => expect(openPairingLink).toHaveBeenCalled());
    expect(onIssued).not.toHaveBeenCalled();
  });

  it("shows the advanced validation error and API error beside the name field", async () => {
    const fetchMock = stubApi({ onCreate: () => json({ error: "Couldn't make the code." }, 500) });
    const user = userEvent.setup();
    renderModal();

    await user.click(await enabledButton("Advanced"));
    const name = screen.getByLabelText("Name");
    await user.click(await enabledButton("Create code"));
    expect(within(name.parentElement).getByText("Give this device a name between 1 and 80 characters.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    )).toBe(false);

    fireEvent.change(name, { target: { value: "a".repeat(81) } });
    await user.click(await enabledButton("Create code"));
    expect(within(name.parentElement).getByText("Give this device a name between 1 and 80 characters.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    )).toBe(false);

    fireEvent.change(name, { target: { value: "Kitchen script" } });
    await user.click(await enabledButton("Create code"));
    expect(await within(name.parentElement).findByText("Couldn't make the code.")).toBeInTheDocument();
  });
});
