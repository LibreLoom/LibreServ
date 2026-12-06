import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import ReconnectView from "./ReconnectView.jsx";

const mocks = vi.hoisted(() => ({
  checkAddress: vi.fn(),
  setCredentials: vi.fn(),
  setupTest: vi.fn(),
}));

vi.mock("./api.js", () => ({
  checkAddress: mocks.checkAddress,
  setCredentials: mocks.setCredentials,
  setupTest: mocks.setupTest,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const STATUS = {
  state: "reconnect",
  address: "maria@chenfamily.example",
  provider: "fastmail",
  provider_name: "Fastmail",
  signin: "app_password",
  last_sync_at: 1764400000,
  running: false,
  counts: { messages: 48212, attachments: 9730, folders: 9, people: 412, left: 214, events: 31 },
  problem: { code: "needs_reconnect", message: "This backup needs to sign in again." },
};

const CHECK = {
  domain: "chenfamily.example",
  provider: "fastmail",
  provider_name: "Fastmail",
  signin: "app_password",
  server: { host: "imap.fastmail.com", port: 993, security: "tls" },
  help: { kind: "vendor", url: "https://www.fastmail.help/hc/articles/360058752854" },
  warning: null,
};

function renderReconnect(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ReconnectView file={FILE} canWrite status={STATUS} {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.checkAddress.mockReset();
  mocks.setCredentials.mockReset();
  mocks.setupTest.mockReset();
  mocks.checkAddress.mockResolvedValue(CHECK);
  mocks.setCredentials.mockResolvedValue({ ok: true });
  mocks.setupTest.mockResolvedValue({ steps: [], folders: [] });
});

describe("ReconnectView", () => {
  it("signs in again with a new app password", async () => {
    renderReconnect();

    expect(screen.getByText("Sign in again")).toBeTruthy();
    expect(screen.getByText("This backup lost its sign-in. Your mail is still here.")).toBeTruthy();
    expect(
      await screen.findByRole("link", { name: /How to get one from Fastmail/ }),
    ).toBeTruthy();

    const connect = screen.getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();

    fireEvent.change(screen.getByLabelText("App password"), {
      target: { value: "fresh-app-pass" },
    });
    await waitFor(() => expect(connect).toBeEnabled());
    fireEvent.click(connect);

    await waitFor(() =>
      expect(mocks.setCredentials).toHaveBeenCalledWith(FILE, { password: "fresh-app-pass" }),
    );
  });

  it("starts a generic server with the details already saved", async () => {
    renderReconnect({
      status: {
        ...STATUS,
        signin: "password",
        provider: "generic",
        host: "mail.chenfamily.example",
        port: 143,
        security: "starttls",
        username: "maria@chenfamily.example",
      },
    });

    expect(
      await screen.findByText(
        "The server details saved with this backup. Change anything that is wrong.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Server")).toHaveValue("mail.chenfamily.example");
    expect(screen.getByLabelText("Port")).toHaveValue(143);
  });

  it("does not save a password the server refused", async () => {
    mocks.setupTest.mockRejectedValueOnce(
      Object.assign(new Error("The server said no. Check the password."), {
        code: "sign_in_refused",
        data: { steps: [] },
      }),
    );
    renderReconnect();

    fireEvent.change(await screen.findByLabelText("App password"), {
      target: { value: "wrong" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText(/server said no/i)).toBeInTheDocument();
    expect(mocks.setCredentials).not.toHaveBeenCalled();
  });

  it("asks a Read-only person to get help instead of showing a form", () => {
    renderReconnect({ canWrite: false });

    expect(screen.getByText("Ask someone with Write access to sign in again.")).toBeTruthy();
    expect(screen.queryByLabelText("App password")).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });
});
