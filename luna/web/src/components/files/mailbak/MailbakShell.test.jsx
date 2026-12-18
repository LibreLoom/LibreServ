import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import MailbakShell from "./MailbakShell.jsx";

vi.mock("./SettingsView.jsx", () => ({
  default: ({ onBack, goTo }) => (
    <div data-testid="settings-view">
      <button type="button" onClick={onBack}>Back to mail</button>
      <button type="button" onClick={() => goTo("left")}>Moved or deleted link</button>
    </div>
  ),
}));

vi.mock("./views/MailView.jsx", () => ({
  default: ({ search, params, onOpenPerson }) => (
    <div data-testid="mail-view">
      <span>{`search:${search}`}</span>
      <span>{`from:${params?.from || ""}`}</span>
      <span>{`message:${params?.messageId ?? ""}`}</span>
      <button type="button" onClick={() => onOpenPerson?.("maria@example.com")}>
        Open person
      </button>
    </div>
  ),
}));

vi.mock("./views/PeopleView.jsx", () => ({
  default: ({ initialKey, goTo }) => (
    <div data-testid="people-view">
      <span>{`person:${initialKey || ""}`}</span>
      <button type="button" onClick={() => goTo("mail", { from: "maria@example.com" })}>
        Their mail
      </button>
    </div>
  ),
}));

vi.mock("./views/AttachmentsView.jsx", () => ({
  default: ({ initialFrom }) => <div data-testid="attachments-view">{`from:${initialFrom}`}</div>,
}));

vi.mock("./views/SubscriptionsView.jsx", () => ({
  default: () => <div data-testid="subscriptions-view" />,
}));

vi.mock("./views/CalendarView.jsx", () => ({
  default: () => <div data-testid="calendar-view" />,
}));

vi.mock("./views/StorageView.jsx", () => ({
  default: () => <div data-testid="storage-view" />,
}));

vi.mock("./views/LeftView.jsx", () => ({
  default: () => <div data-testid="left-view" />,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const STATUS = {
  state: "ready",
  running: false,
  last_sync_at: 1764400000,
  counts: { messages: 48212, left: 214 },
  problem: null,
};

function renderShell(props = {}) {
  return render(
    <div className="surface-primary">
      <MailbakShell file={FILE} canWrite status={STATUS} {...props} />
    </div>,
  );
}

function stubPhone() {
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MailbakShell", () => {
  it("renders every view tab and switches views", async () => {
    renderShell();

    expect(screen.getByTestId("mail-view")).toBeInTheDocument();
    expect(screen.getAllByRole("radio")).toHaveLength(7);

    fireEvent.click(screen.getByRole("radio", { name: "People" }));

    expect(screen.getByTestId("people-view")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("mail-view")).toBeNull());
  });

  it("opens Settings from the gear and returns with its back arrow", async () => {
    renderShell();

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));

    expect(screen.getByTestId("settings-view")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "Email backup views" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Back to mail" }));

    expect(screen.getByTestId("mail-view")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("settings-view")).toBeNull());
    expect(screen.getByRole("radiogroup", { name: "Email backup views" })).toBeInTheDocument();
  });

  it("carries a person and a sender filter between views", () => {
    renderShell();

    fireEvent.click(screen.getByRole("button", { name: "Open person" }));
    const people = screen.getByTestId("people-view");
    expect(within(people).getByText("person:maria@example.com")).toBeInTheDocument();

    fireEvent.click(within(people).getByRole("button", { name: "Their mail" }));
    const mail = screen.getByTestId("mail-view");
    expect(within(mail).getByText("from:maria@example.com")).toBeInTheDocument();
  });

  it("shows the left-your-folders count on its tab", () => {
    renderShell();

    const left = screen.getByRole("radio", { name: /Moved or deleted/ });
    expect(within(left).getByText("214")).toBeInTheDocument();
  });

  it("sends a search from another view to Mail", async () => {
    renderShell();
    fireEvent.click(screen.getByRole("radio", { name: "People" }));

    fireEvent.change(screen.getByRole("textbox", { name: "Search all mail" }), {
      target: { value: "kitchen" },
    });

    expect(await screen.findByTestId("mail-view")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("people-view")).toBeNull());
    expect(
      within(screen.getByTestId("mail-view")).getByText("search:kitchen"),
    ).toBeInTheDocument();
  });

  it("opens a view from the Settings link", async () => {
    renderShell();

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Moved or deleted link" }));

    expect(screen.getByTestId("left-view")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId("settings-view")).toBeNull());
  });

  it("renders the bottom bar and More sheet on a phone", async () => {
    stubPhone();
    renderShell();

    expect(screen.queryByRole("radiogroup", { name: "Email backup views" })).toBeNull();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: /Subscriptions/ }));

    expect(screen.getByTestId("subscriptions-view")).toBeInTheDocument();
  });
});
