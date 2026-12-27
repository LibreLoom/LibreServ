import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Wizard from "./Wizard.jsx";

const mocks = vi.hoisted(() => ({
  checkAddress: vi.fn(),
  setupTest: vi.fn(),
  setupFinish: vi.fn(),
  saveSetupProgress: vi.fn(),
  folders: vi.fn(),
  microsoftStart: vi.fn(),
  microsoftPoll: vi.fn(),
}));

vi.mock("./api.js", () => ({
  checkAddress: mocks.checkAddress,
  setupTest: mocks.setupTest,
  setupFinish: mocks.setupFinish,
  saveSetupProgress: mocks.saveSetupProgress,
  folders: mocks.folders,
  microsoftStart: mocks.microsoftStart,
  microsoftPoll: mocks.microsoftPoll,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const CHECK = {
  domain: "chenfamily.example",
  provider: "fastmail",
  provider_name: "Fastmail",
  mx_host: "in1-smtp.messagingengine.com",
  signin: "app_password",
  server: { host: "imap.fastmail.com", port: 993, security: "tls" },
  help: { kind: "vendor", url: "https://www.fastmail.help/hc/articles/360058752854" },
  warning: null,
};

const TEST = {
  steps: [
    { label: "Reached the server", ok: true },
    { label: "Signed in", ok: true },
    { label: "Found 3 folders", ok: true },
  ],
  folders: [
    { name: "Inbox", role: "inbox", count: 12408 },
    { name: "Sent", role: "sent", count: 5120 },
    { name: "Archive", role: "archive", count: 24011 },
  ],
};

function renderWizard(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <Wizard file={FILE} canWrite onDone={vi.fn()} {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function nextButton() {
  return screen.getByRole("button", { name: "Continue" });
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.saveSetupProgress.mockResolvedValue({ ok: true });
  mocks.folders.mockResolvedValue([]);
  mocks.microsoftStart.mockResolvedValue({
    user_code: "K7QP-M2XD",
    verify_url: "https://microsoft.com/devicelogin",
    expires_in: 900,
    interval: 5,
  });
  mocks.microsoftPoll.mockResolvedValue({ status: "waiting" });
});

describe("Wizard", () => {
  it("asks for someone with Write access instead of opening the steps", async () => {
    renderWizard({ canWrite: false });

    expect(screen.getByText("Set up this email backup")).toBeTruthy();
    expect(screen.getByText("Ask someone with Write access to set this backup up.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(mocks.checkAddress).not.toHaveBeenCalled();
  });

  it("fades in as late content instead of snapping on", () => {
    renderWizard();

    const clip = screen.getByText("Which email account?").closest("[data-slot='card-clip']");
    expect(clip).toHaveClass("m-late");
  });

  it("starts on the address step and waits for a provider answer", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    renderWizard();

    expect(screen.getByRole("group", { name: "Step 1 of 6: Email address" })).toBeTruthy();
    expect(screen.getByText("Which email account?")).toBeTruthy();
    expect(nextButton()).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });

    expect(await screen.findByText("Fastmail found")).toBeTruthy();
    expect(screen.getByText(/From the mail records for/)).toBeTruthy();
    expect(mocks.checkAddress).toHaveBeenCalledWith(FILE, "maria@chenfamily.example");
    await waitFor(() => expect(nextButton()).toBeEnabled());
  });

  it("keeps the test folders in one draft and starts the backup", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    mocks.setupTest.mockResolvedValue(TEST);
    mocks.setupFinish.mockResolvedValue({ ok: true });
    const onDone = vi.fn();
    renderWizard({ onDone });

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });
    await screen.findByText("Fastmail found");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByRole("group", { name: "Step 2 of 6: Sign in" })).toBeTruthy();
    expect(screen.getByText("Add an app password")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("App password"), {
      target: { value: "app-pass" },
    });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByText("Reached the server")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Step 3 of 6: Test" })).toBeTruthy();
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByRole("group", { name: "Step 4 of 6: Folders" })).toBeTruthy();
    expect(await screen.findByText("Inbox")).toBeTruthy();
    expect(screen.getByText("Archive")).toBeTruthy();
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByRole("group", { name: "Step 5 of 6: Schedule" })).toBeTruthy();
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByRole("group", { name: "Step 6 of 6: Start" })).toBeTruthy();
    expect(screen.getByText("Ready to start")).toBeTruthy();
    expect(screen.getByText("maria@chenfamily.example")).toBeTruthy();
    expect(screen.getByText("Every hour")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start backup" }));

    await waitFor(() => expect(mocks.setupFinish).toHaveBeenCalledTimes(1));
    expect(mocks.setupFinish).toHaveBeenCalledWith(
      FILE,
      expect.objectContaining({
        address: "maria@chenfamily.example",
        provider: "fastmail",
        signin: "app_password",
        password: "app-pass",
        folders: ["Inbox", "Sent"],
        schedule: "1h",
        index_search: true,
        index_ocr: true,
        index_photos: true,
      }),
    );
    const body = mocks.setupFinish.mock.calls[0][1];
    expect(body).not.toHaveProperty("check");
    expect(body).not.toHaveProperty("test");
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it("opens Search and Photos settings from the start step", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    mocks.setupTest.mockResolvedValue(TEST);
    mocks.setupFinish.mockResolvedValue({ ok: true });
    renderWizard();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });
    await screen.findByText("Fastmail found");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 2 of 6: Sign in" });
    fireEvent.change(screen.getByLabelText("App password"), {
      target: { value: "app-pass" },
    });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 3 of 6: Test" });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 4 of 6: Folders" });
    await screen.findByText("Inbox");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 5 of 6: Schedule" });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 6 of 6: Start" });
    expect(screen.getByText(/Mail will show up in search and Photos\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Search and Photos")).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Show attachment photos in Photos" }),
    );
    expect(
      within(dialog).getByRole("switch", { name: "Show attachment photos in Photos" }),
    ).not.toBeChecked();
    expect(
      screen.getByText(/Only what you kept on will show up in search and Photos\./),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Start backup" }));

    await waitFor(() => expect(mocks.setupFinish).toHaveBeenCalledTimes(1));
    expect(mocks.setupFinish.mock.calls[0][1]).toMatchObject({
      index_search: true,
      index_ocr: true,
      index_photos: false,
    });
  });

  it("goes back from a failed test to the sign-in step", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    mocks.setupTest.mockRejectedValue(
      Object.assign(new Error("The server said no. Check the password."), {
        code: "sign_in_refused",
        status: 401,
        data: {
          steps: [
            { label: "Reached the server", ok: true },
            { label: "Sign in failed", ok: false },
          ],
        },
      }),
    );
    renderWizard();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });
    await screen.findByText("Fastmail found");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 2 of 6: Sign in" });
    fireEvent.change(screen.getByLabelText("App password"), {
      target: { value: "wrong" },
    });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(await screen.findByText("The test didn't pass")).toBeTruthy();
    expect(screen.getByText("Sign in failed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("group", { name: "Step 2 of 6: Sign in" })).toBeTruthy();
  });

  it("resumes at the saved step with its draft", async () => {
    renderWizard({
      initialProgress: {
        current_step: "folders",
        step_data: {
          address: "maria@chenfamily.example",
          provider: "fastmail",
          signin: "app_password",
          check: CHECK,
          test: TEST,
          folders: ["Inbox"],
          schedule: "6h",
          index_photos: false,
        },
      },
    });

    expect(await screen.findByRole("group", { name: "Step 4 of 6: Folders" })).toBeTruthy();
    expect(screen.getByText("Inbox")).toBeTruthy();
    expect(screen.getByText("Archive")).toBeTruthy();
    expect(mocks.checkAddress).not.toHaveBeenCalled();
    expect(mocks.saveSetupProgress).not.toHaveBeenCalled();
  });

  it("saves progress on each step with the password outside the draft", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    mocks.setupTest.mockResolvedValue(TEST);
    renderWizard();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });
    await screen.findByText("Fastmail found");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 2 of 6: Sign in" });
    await waitFor(() => expect(mocks.saveSetupProgress).toHaveBeenCalledTimes(1));
    const [fileArg, firstBody] = mocks.saveSetupProgress.mock.calls[0];
    expect(fileArg).toEqual(FILE);
    expect(firstBody.current_step).toBe("signin");
    expect(firstBody.step_data).toMatchObject({
      address: "maria@chenfamily.example",
      provider: "fastmail",
      signin: "app_password",
    });
    expect(firstBody.step_data).not.toHaveProperty("password");
    expect(firstBody).not.toHaveProperty("password");

    fireEvent.change(screen.getByLabelText("App password"), {
      target: { value: "app-pass" },
    });
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    await screen.findByRole("group", { name: "Step 3 of 6: Test" });
    await waitFor(() => expect(mocks.saveSetupProgress).toHaveBeenCalledTimes(2));
    const secondBody = mocks.saveSetupProgress.mock.calls[1][1];
    expect(secondBody.current_step).toBe("test");
    expect(secondBody.step_data).not.toHaveProperty("password");
    expect(secondBody.password).toBe("app-pass");
  });

  it("stays on the step and says when progress could not be saved", async () => {
    mocks.checkAddress.mockResolvedValue(CHECK);
    mocks.saveSetupProgress.mockRejectedValue(
      Object.assign(new Error("Setup progress is too large to save."), {
        status: 400,
      }),
    );
    renderWizard();

    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "maria@chenfamily.example" },
    });
    await screen.findByText("Fastmail found");
    await waitFor(() => expect(nextButton()).toBeEnabled());
    fireEvent.click(nextButton());

    expect(
      await screen.findByText("Setup progress is too large to save."),
    ).toBeTruthy();
    expect(screen.getByRole("group", { name: "Step 1 of 6: Email address" })).toBeTruthy();
  });
});
