import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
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

/** @param {{ onCreate?: (body: any) => Response }} [options] */
function stubApi({ onCreate } = {}) {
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
        last_location: "",
        ...(body.enroll ? { token: "code-123" } : {}),
      });
    }
    if (path === "/api/v1/device-tokens/t1" && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** @param {{ onClose?: () => void, reconnectName?: string, devices?: any[], onIssued?: (device: any, code: string) => void, onDiscarded?: (id: string) => void }} [props] */
function renderModal(props = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onClose = props.onClose || vi.fn();
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DevicesAddModal open onClose={onClose} {...props} />
        </MemoryRouter>
      </QueryClientProvider>
    </ToastProvider>,
  );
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

  it("creates an advanced code for another app with its chosen scopes", async () => {
    const fetchMock = stubApi();
    const user = userEvent.setup();
    renderModal();

    await user.click(await screen.findByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute("aria-expanded", "true");
    await user.type(screen.getByLabelText("Name"), "Kitchen script");

    const files = screen.getByRole("switch", { name: "Files" });
    const manage = screen.getByRole("switch", { name: "Manage other apps" });
    expect(files).toHaveAttribute("aria-checked", "true");
    expect(manage).toHaveAttribute("aria-checked", "false");

    await user.click(manage);
    await user.click(await enabledButton("Create code"));

    expect(await screen.findByText("This code works for 15 minutes.")).toBeInTheDocument();
    expect(screen.getByLabelText("Luna address")).toHaveValue(window.location.origin);
    expect(screen.getByLabelText("Code")).toHaveValue("code-123");
    expect(screen.queryByLabelText("QR code for Luna address and code")).toBeNull();

    const createCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === "/api/v1/device-tokens" && init?.method === "POST",
    );
    expect(JSON.parse(createCall[1].body)).toEqual({
      name: "Kitchen script",
      enroll: true,
      files: true,
      manage_other_apps: true,
    });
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
});
