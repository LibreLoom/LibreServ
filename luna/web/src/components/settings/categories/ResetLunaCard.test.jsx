import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import ResetLunaCard from "./ResetLunaCard.jsx";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <ResetLunaCard />
      </QueryClientProvider>
    </ToastProvider>,
  );
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function routes(table) {
  const fetchMock = vi.fn(async (/** @type {any} */ url) => {
    const path = new URL(String(url), "http://luna.test").pathname;
    const answer = table[path];
    return answer ? answer() : json(404, { error: "not found" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function posted(fetchMock, path) {
  return fetchMock.mock.calls
    .filter(([url, init]) => String(url).includes(path) && /** @type {any} */ (init)?.method === "POST")
    .map(([, init]) => JSON.parse(/** @type {any} */ (init).body));
}

async function openResetDialog(user) {
  await user.click(screen.getByRole("button", { name: "Reset this Luna" }));
  const dialog = await screen.findByRole("dialog", { name: "Reset this Luna?" });
  await user.type(within(dialog).getByLabelText(/Type your password/i), "hunter22");
  const confirm = within(dialog).getByRole("button", { name: "Reset this Luna" });
  await waitFor(() => expect(confirm).toBeEnabled());
  return dialog;
}

describe("ResetLunaCard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resets in one password step with no Connect choice", async () => {
    const fetchMock = routes({
      "/api/v1/system/factory-reset": () => json(500, { error: "Luna couldn't finish the reset. Try again." }),
    });
    const user = userEvent.setup();
    renderCard();

    const dialog = await openResetDialog(user);
    expect(within(dialog).getByText(/stays linked to Luna Connect and keeps its device token/)).toBeInTheDocument();
    expect(within(dialog).getByText(/unlink it on the Luna Connect website/)).toBeInTheDocument();
    expect(within(dialog).getByText(/offsite backups are left alone/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/If this Luna is linked/)).toBeNull();
    expect(posted(fetchMock, "/api/v1/system/factory-reset")).toHaveLength(0);

    await user.click(within(dialog).getByRole("button", { name: "Reset this Luna" }));
    await waitFor(() => expect(posted(fetchMock, "/api/v1/system/factory-reset")).toHaveLength(1));
    expect(posted(fetchMock, "/api/v1/system/factory-reset")[0]).toEqual({
      confirm: true,
      password: "hunter22",
    });
    expect(posted(fetchMock, "/api/v1/system/factory-reset")[0]).not.toHaveProperty("connect");
  });

  it("keeps a wrong-password error inside the dialog", async () => {
    routes({
      "/api/v1/system/factory-reset": () => json(401, { error: "That password is wrong. Reset was not started." }),
    });
    const user = userEvent.setup();
    renderCard();

    const dialog = await openResetDialog(user);
    await user.click(within(dialog).getByRole("button", { name: "Reset this Luna" }));
    expect(await screen.findByText(/password is wrong/i)).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Reset this Luna?" })).toBeInTheDocument();
  });
});
