import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AdminTokensPage from "./AdminTokensPage.jsx";

const adminApiMock = vi.fn(async (path) => {
  if (path.startsWith("/admin/device-tokens")) {
    return {
      tokens: [
        {
          id: "dev_1",
          // The list carries only a short hint and the order reference; the token is never returned.
          device_token_hint: "7K4M-…",
          order_ref: "ORDER-1001",
          kind: "official",
          status: "unbound",
          created_at: 1700000000,
          can_revoke: true,
        },
        {
          id: "dev_2",
          device_token_hint: "ABCD-…",
          order_ref: "",
          kind: "official",
          status: "unbound",
          created_at: 1690000000,
          can_revoke: true,
        },
      ],
      pagination: {
        total: 2,
        limit: 25,
        offset: 0,
        has_more: false,
      },
    };
  }
  return {};
});

vi.mock("../components/AdminLayout.jsx", () => ({
  AdminLayout: ({ children }) => <div data-testid="admin-layout">{children}</div>,
}));

vi.mock("../context/AdminAuthContext.jsx", () => ({
  useAdminAuth: () => ({
    account: { email: "admin@example.com" },
    logout: vi.fn(),
  }),
  adminApi: (...args) => adminApiMock(...args),
}));

vi.mock("../context/ThemeContext.jsx", () => ({
  useTheme: () => ({ toggle: vi.fn() }),
}));

describe("AdminTokensPage", () => {
  beforeEach(() => {
    adminApiMock.mockClear();
  });

  it("shows device tokens, search, pagination and mint controls", async () => {
    render(
      <MemoryRouter>
        <AdminTokensPage />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("admin-layout")).toBeTruthy();
    expect(screen.getByTestId("device-tokens-table")).toBeTruthy();
    expect(screen.getByText(/Every token is saved/i)).toBeTruthy();
    expect(screen.getByText(/Create up to 500 for the installer USB/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create device token$/i })).toBeTruthy();
    expect(screen.getByTestId("bulk-tokens")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create 100 device tokens/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Download TOKENS/i })).toBeTruthy();
    expect(screen.getByLabelText(/Search Lunas/i)).toBeTruthy();
    expect(screen.getByTestId("pagination-controls")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Previous page/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Next page/i })).toBeTruthy();
    const detailsButton = await screen.findByRole("button", { name: /Details for ORDER-1001/i });
    expect(screen.getByText("ORDER-1001")).toBeTruthy();
    expect(screen.getByText("ABCD-…")).toBeTruthy();
    expect(screen.queryByText("7K4M-…")).toBeNull();
    fireEvent.click(detailsButton);
    const details = await screen.findByTestId("device-token-details-dev_1");
    expect(within(details).getByText("7K4M-…")).toBeTruthy();
    expect(within(details).getByText("Official")).toBeTruthy();
    // Missing account and address both read as "Not set".
    expect(within(details).getAllByText("Not set").length).toBe(2);
    expect(screen.queryByText("None")).toBeNull();
    expect(screen.queryByText(/Show pairing details|Verification code|Device ID/i)).toBeNull();
    expect(screen.getByText(/Showing 1–2 of 2 Lunas/i)).toBeTruthy();
  });

  it("keeps the filters in one segmented control with Refresh outside it", async () => {
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);
    await screen.findByText("ORDER-1001");
    const group = screen.getByRole("group", { name: /Filter device tokens/i });
    expect(within(group).getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(group).queryByRole("button", { name: /Refresh/i })).toBeNull();

    fireEvent.click(within(group).getByRole("button", { name: "In use" }));
    expect(within(group).getByRole("button", { name: "In use" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => {
      expect(adminApiMock).toHaveBeenCalledWith(expect.stringContaining("status=bound"));
    });
  });

  it("shows a newly minted token and keeps a copy staff can reveal later", async () => {
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);
    await screen.findByText("ORDER-1001");
    adminApiMock.mockResolvedValueOnce({ device_token: "12345678-9ABC-DEFG-HJKM".replace(/-/g, "").slice(0, 20) });
    fireEvent.click(screen.getByRole("button", { name: /Create device token$/i }));
    expect(await screen.findByText("1234-5678-9ABC-DEFG-HJKM")).toBeTruthy();
    expect(screen.getByText(/Staff can show it again from the token list/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy device token/i })).toBeTruthy();
    expect(adminApiMock.mock.calls.some(([path]) => String(path).includes("reveal"))).toBe(false);
  });

  it("reveals a saved token only after the staff password, in a dialog", async () => {
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);
    await screen.findByText("ORDER-1001");
    fireEvent.click(screen.getByRole("button", { name: /Details for ORDER-1001/i }));
    const details = await screen.findByTestId("device-token-details-dev_1");
    expect(within(details).getByText("7K4M-…")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(within(details).getByRole("button", { name: /^Show token$/i }));
    const dialog = await screen.findByRole("dialog", { name: /Show device token/i });
    expect(within(dialog).getByText("ORDER-1001")).toBeTruthy();
    expect(within(dialog).getByText("7K4M-…")).toBeTruthy();
    expect(screen.getByTestId("device-tokens-table").querySelector("[role='dialog']")).toBeNull();

    fireEvent.change(within(dialog).getByLabelText(/Staff password/i), { target: { value: "password1234" } });
    adminApiMock.mockResolvedValueOnce({ device_token: "7K4M2Q9XR8N36T5W1PZH" });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Show token$/i }));

    expect(await screen.findByText("7K4M-2Q9X-R8N3-6T5W-1PZH")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /Copy token/i })).toBeTruthy();
    expect(adminApiMock).toHaveBeenCalledWith("/admin/device-tokens/dev_1/reveal", {
      method: "POST",
      body: JSON.stringify({ password: "password1234" }),
      cache: "no-store",
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /^Done$/i }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("confirms a row action in the shared dialog and shows its error in the table card", async () => {
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);
    await screen.findByText("ORDER-1001");
    fireEvent.click(screen.getByRole("button", { name: /Revoke ORDER-1001/i }));

    const dialog = await screen.findByRole("dialog", { name: /Revoke ORDER-1001/i });
    expect(within(dialog).getByText(/can no longer pair/i)).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Revoke ORDER-1001/i }));
    adminApiMock.mockRejectedValueOnce(new Error("Could not revoke this token."));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /Revoke token/i }));

    const error = await screen.findByRole("alert");
    expect(error.textContent).toBe("Could not revoke this token.");
    expect(within(screen.getByTestId("device-tokens-table")).getByRole("alert")).toBeTruthy();
  });

  it("shows a legacy row as a hint, never as the token", async () => {
    adminApiMock.mockResolvedValueOnce({
      tokens: [{
        id: "dev_old",
        device_token_hint: "…1PZH",
        order_ref: "ORDER-OLD",
        kind: "official",
        status: "unbound",
        created_at: 1690000000,
        can_revoke: true,
        can_reveal: false,
      }],
      pagination: { total: 1, limit: 25, offset: 0, has_more: false },
    });
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);

    const detailsButton = await screen.findByRole("button", { name: /Details for ORDER-OLD/i });
    expect(screen.queryByText("…1PZH")).toBeNull();
    fireEvent.click(detailsButton);
    const details = await screen.findByTestId("device-token-details-dev_old");
    expect(within(details).getByText("Device token")).toBeTruthy();
    expect(within(details).getByText("…1PZH")).toBeTruthy();
    expect(within(details).getByText(/Only a hint was saved/i)).toBeTruthy();
    expect(within(details).queryByRole("button", { name: /Show token/i })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends the order reference when minting and shows a bulk list once", async () => {
    render(<MemoryRouter><AdminTokensPage /></MemoryRouter>);
    await screen.findByText("ORDER-1001");
    fireEvent.change(screen.getByLabelText(/Order reference/i, { selector: "#order-ref" }), { target: { value: "ORDER-7" } });
    adminApiMock.mockResolvedValueOnce({ device_token: "7K4M2Q9XR8N36T5W1PZH" });
    fireEvent.click(screen.getByRole("button", { name: /Create device token$/i }));
    await screen.findByTestId("token-reveal");
    expect(adminApiMock).toHaveBeenCalledWith("/admin/device-tokens", {
      method: "POST",
      body: JSON.stringify({ order_ref: "ORDER-7" }),
      cache: "no-store",
    });

    adminApiMock.mockResolvedValueOnce({ tokens: ["7K4M2Q9XR8N36T5W1PZH", "ABCDEFGHJKMNPQRSTVWX"] });
    fireEvent.click(screen.getByRole("button", { name: /Create 100 device tokens/i }));
    expect(await screen.findByText("2 device tokens")).toBeTruthy();
    expect(screen.queryByText(/file name TOKENS/i)).toBeNull();
  });

  it("submits search query and clears search", async () => {
    render(
      <MemoryRouter>
        <AdminTokensPage />
      </MemoryRouter>,
    );
    await screen.findByText("ORDER-1001");
    const searchInput = screen.getByLabelText(/Search Lunas/i);
    fireEvent.change(searchInput, { target: { value: "mydevice" } });
    fireEvent.click(screen.getByRole("button", { name: /^Search$/i }));

    await waitFor(() => {
      expect(adminApiMock).toHaveBeenCalledWith(
        expect.stringContaining("q=mydevice")
      );
    });

    const clearButton = screen.getByLabelText(/Clear search/i);
    fireEvent.click(clearButton);
    expect(searchInput.value).toBe("");
  });
});
