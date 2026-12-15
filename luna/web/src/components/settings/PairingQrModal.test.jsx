import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toCanvas = vi.fn();
vi.mock("qrcode", () => ({ toCanvas: (...args) => toCanvas(...args) }));

import PairingQrModal from "./PairingQrModal.jsx";
import { encodePairing } from "../../lib/pairing.js";

function stubAddresses(addresses) {
  vi.stubGlobal("fetch", vi.fn(async () =>
    new Response(JSON.stringify(addresses), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
}

function renderModal(props) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PairingQrModal {...props} />
    </QueryClientProvider>,
  );
}

describe("PairingQrModal", () => {
  beforeEach(() => {
    stubAddresses({
      remote: null,
      local: [{ host: "luna.local", url: "http://luna.local" }],
      lan_blocked: false,
    });
  });

  afterEach(() => {
    toCanvas.mockReset();
    vi.unstubAllGlobals();
  });

  it("draws the address and token as a QR code and warns who can use it", async () => {
    toCanvas.mockResolvedValue(undefined);
    renderModal({ open: true, token: "tok-123", onClose: () => {} });
    await waitFor(() => expect(toCanvas).toHaveBeenCalled());
    const [canvas, payload] = toCanvas.mock.calls[0];
    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    expect(payload).toBe(encodePairing(window.location.origin, "tok-123"));
    expect(screen.getByText(/Anyone who scans it can reach your files/)).toBeInTheDocument();
    expect(screen.getByLabelText("QR code for Luna address and access token")).toBeInTheDocument();
  });

  it("uses the Connect URL when LAN access is blocked", async () => {
    stubAddresses({
      remote: { host: "photos.luna.servers.libreloom.org", url: "https://photos.luna.servers.libreloom.org" },
      local: [],
      lan_blocked: true,
    });
    toCanvas.mockResolvedValue(undefined);
    renderModal({ open: true, token: "tok-123", onClose: () => {} });
    await waitFor(() => expect(toCanvas).toHaveBeenCalled());
    const [, payload] = toCanvas.mock.calls[0];
    expect(payload).toBe(encodePairing("https://photos.luna.servers.libreloom.org", "tok-123"));
  });

  it("falls back to telling the person to copy the token when drawing fails", async () => {
    toCanvas.mockRejectedValue(new Error("no canvas"));
    renderModal({ open: true, token: "tok-123", onClose: () => {} });
    expect(await screen.findByText(/Could not draw the QR code\. Copy the access token instead\./)).toBeInTheDocument();
  });

  it("draws nothing while closed or without a token", () => {
    renderModal({ open: false, token: "tok-123", onClose: () => {} });
    renderModal({ open: true, token: "", onClose: () => {} });
    expect(toCanvas).not.toHaveBeenCalled();
  });

  it("closes from Done", async () => {
    toCanvas.mockResolvedValue(undefined);
    const onClose = vi.fn();
    renderModal({ open: true, token: "tok", onClose });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
