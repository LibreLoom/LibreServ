import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import DeviceTokenAdvanced from "./DeviceTokenAdvanced.jsx";

let mockRole = "admin";
vi.mock("../../../context/AuthContext", () => ({
  useOptionalAuth: () => ({ user: { id: "1", role: mockRole } }),
}));

const TOKEN = "7K4M2Q9XR8N36T5W1PZH";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubApi(tokenSet = true, extra = {}) {
  const fetchMock = vi.fn(async (url, init = {}) => {
    const path = String(url);
    const method = init.method || "GET";
    if (path === "/api/v1/connect/status") return json({ state: "unbound", device_token_set: tokenSet, ...extra });
    if (path === "/api/v1/connect/device-token" && method === "PUT") return json({ ok: true });
    if (path === "/api/v1/connect/device-token" && method === "DELETE") return json({ ok: true });
    if (path === "/api/v1/connect/device-token/reveal" && method === "POST") {
      const body = JSON.parse(init.body || "{}");
      if (body.password === "wrong") return json({ error: "That password is wrong. The device token was not shown." }, 401);
      return json({ device_token: TOKEN });
    }
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <DeviceTokenAdvanced />
      </QueryClientProvider>
      <Toaster />
    </ToastProvider>,
  );
}

describe("DeviceTokenAdvanced", () => {
  beforeEach(() => {
    mockRole = "admin";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows that a device token is set without displaying it", async () => {
    stubApi();
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(await screen.findByText("Set")).toBeInTheDocument();
    expect(screen.queryByText(/7K4M/)).not.toBeInTheDocument();
  });

  it("shows the saved token only after the Admin enters their password", async () => {
    const fetchMock = stubApi(true);
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    await user.click(await screen.findByRole("button", { name: "Show token" }));
    const dialog = await screen.findByRole("dialog", { name: "Show device token" });
    await user.type(within(dialog).getByLabelText("Your Luna password"), "hunter22hunter1");
    await user.click(within(dialog).getByRole("button", { name: "Show token" }));

    expect(await within(dialog).findByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/device-token/reveal",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ password: "hunter22hunter1" }) }),
    ));
  });

  it("keeps the token hidden when the password is wrong", async () => {
    stubApi(true);
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    await user.click(await screen.findByRole("button", { name: "Show token" }));
    const dialog = await screen.findByRole("dialog", { name: "Show device token" });
    await user.type(within(dialog).getByLabelText("Your Luna password"), "wrong");
    await user.click(within(dialog).getByRole("button", { name: "Show token" }));

    expect(await within(dialog).findByText("That password is wrong. The device token was not shown.")).toBeInTheDocument();
    expect(within(dialog).queryByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).not.toBeInTheDocument();
  });

  it("sets the device token locally", async () => {
    const fetchMock = stubApi(false);
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(await screen.findByText("Not set")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set token" }));
    const dialog = await screen.findByRole("dialog", { name: "Set device token" });
    const save = within(dialog).getByRole("button", { name: "Save token" });
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Device token"), "7k4m-2q9x-r8n3-6t5w-1pzh");
    await user.click(save);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/device-token",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ device_token: TOKEN }) }),
    ));
    expect(await screen.findByText("Device token saved.")).toBeInTheDocument();
  });

  it("warns before replacing a linked Luna's token that it disconnects Connect", async () => {
    stubApi(true, { state: "bound", paired: true, connect_active: true });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(screen.getByText("Changing it disconnects this Luna from Luna Connect.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Replace token" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace device token" });
    expect(within(dialog).getByText(/Changing the device token disconnects this Luna from Luna Connect/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Your backups stay there; disconnect the old Luna on the website before pairing the new token/)).toBeInTheDocument();
  });

  it("keeps neutral copy for an unlinked Luna with a saved token", async () => {
    stubApi(true);
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect((await screen.findAllByText("Saved on Luna only. Connect and remote access do not change.")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/disconnects this Luna from Luna Connect/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Replace token" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace device token" });
    expect(within(dialog).queryByText(/disconnects this Luna from Luna Connect/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Remove device token" }));
    const removeDialog = await screen.findByRole("dialog", { name: "Remove device token?" });
    expect(within(removeDialog).getByText(/does not change Luna Connect or remote access/)).toBeInTheDocument();
    expect(within(removeDialog).queryByText(/stays in your account until you unlink it there/)).not.toBeInTheDocument();
  });

  it("replaces the token of a linked Luna", async () => {
    const fetchMock = stubApi(true, { state: "bound", paired: true, connect_active: true });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    await user.click(await screen.findByRole("button", { name: "Replace token" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace device token" });
    await user.type(within(dialog).getByLabelText("Device token"), "7k4m-2q9x-r8n3-6t5w-1pzh");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/device-token",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ device_token: TOKEN }) }),
    ));
    expect(await screen.findByText("Device token saved.")).toBeInTheDocument();
  });

  it("keeps neutral copy for a saved bound state without a working credential", async () => {
    stubApi(true, { state: "bound", paired: true, connect_active: false });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect((await screen.findAllByText("Saved on Luna only. Connect and remote access do not change.")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Changing it disconnects this Luna from Luna Connect/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Replace token" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace device token" });
    expect(within(dialog).queryByText(/disconnects this Luna from Luna Connect/)).not.toBeInTheDocument();
  });

  it("shows a Member the token state but no set or replace action", async () => {
    mockRole = "member";
    const fetchMock = stubApi();
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(await screen.findByText("Set")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Replace token" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set token" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show token" })).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it("shows a refused token in the section but not in the replace modal", async () => {
    stubApi(true, { connect_error: "Luna Connect did not accept this device token." });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(await screen.findByText("Luna Connect did not accept this device token.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Replace token" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace device token" });
    expect(within(dialog).queryByText("Luna Connect did not accept this device token.")).not.toBeInTheDocument();
    expect(within(dialog).getByText(/quick-start guide/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Luna Connect" })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
  });

  it("shows a revoked Luna with the website link even when Connect also sends an error", async () => {
    stubApi(true, { state: "revoked", connect_error: "Luna Connect no longer accepts this Luna's connection." });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(await screen.findByRole("link", { name: "Luna Connect website" })).toHaveAttribute(
      "href",
      "https://connect.luna.libreloom.org",
    );
    expect(screen.getByText(/Reconnect this Luna on the/)).toBeInTheDocument();
    expect(screen.queryByText("Luna Connect no longer accepts this Luna's connection.")).not.toBeInTheDocument();
    // The website is the fix, so no token change is offered.
    expect(screen.queryByRole("button", { name: "Replace token" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove device token" })).not.toBeInTheDocument();
  });

  it("says a pairing window lapses when its token is removed", async () => {
    stubApi(true, { state: "pairing", paired: false, connect_active: false });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(
      screen.getByText("Luna stops contacting Luna Connect. This pairing window will lapse, and you can pair again later."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove device token" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove device token?" });
    expect(
      within(dialog).getByText(/Luna stops contacting Luna Connect\. This pairing window will lapse, and you can pair again later\. Your files are not affected\./),
    ).toBeInTheDocument();
  });

  it("removes a linked Luna's device token after confirming", async () => {
    const fetchMock = stubApi(true, { state: "bound", paired: true, connect_active: true });
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    expect(screen.getByText(/Luna stops contacting Luna Connect and stays in your account/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Remove device token" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Your files are not affected/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove device token" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/connect/device-token",
      expect.objectContaining({ method: "DELETE" }),
    ));
    expect(await screen.findByText("Device token removed.")).toBeInTheDocument();
  });

  it("offers no remove action when no token is set or for a Member", async () => {
    stubApi(false);
    const user = userEvent.setup();
    renderSection();

    await user.click(await screen.findByRole("button", { name: "Device token" }));
    await screen.findByText("Not set");
    expect(screen.queryByRole("button", { name: "Remove device token" })).not.toBeInTheDocument();
  });
});
