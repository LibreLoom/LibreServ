import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import PeopleView from "./PeopleView.jsx";

const mocks = vi.hoisted(() => ({
  people: vi.fn(),
  person: vi.fn(),
  mergePeople: vi.fn(),
}));

vi.mock("../api.js", () => ({
  people: mocks.people,
  person: mocks.person,
  mergePeople: mocks.mergePeople,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

const PEOPLE = [
  {
    key: "maria@chenbuilds.example",
    name: "Maria Chen",
    addrs: ["maria@chenbuilds.example", "maria.chen@example.com"],
    count: 412,
    attachments: 38,
    first: 1552000000,
    last: 1764229000,
  },
  {
    key: "dev@example.com",
    name: "Dev Patel",
    addrs: ["dev@example.com"],
    count: 287,
    attachments: 12,
    first: 1512000000,
    last: 1764000000,
  },
];

const DETAIL = {
  "maria@chenbuilds.example": {
    ...PEOPLE[0],
    per_year: [
      { year: 2019, count: 14 },
      { year: 2020, count: 22 },
    ],
    often_with: [{ key: "sam@example.com", name: "Sam Okafor" }],
  },
  "dev@example.com": {
    ...PEOPLE[1],
    per_year: [{ year: 2020, count: 31 }],
    often_with: [],
  },
};

function renderView(props = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <div className="surface-primary flex min-h-0 flex-1">
          <PeopleView file={FILE} canWrite {...props} />
        </div>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.people.mockResolvedValue(PEOPLE);
  mocks.person.mockImplementation((_file, key) => Promise.resolve(DETAIL[key] || null));
  mocks.mergePeople.mockResolvedValue({ ok: true });
});

describe("PeopleView", () => {
  it("lists people and opens the busiest person", async () => {
    renderView();

    expect(await screen.findByText("Volume")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Maria Chen" })).toBeInTheDocument();
    expect(mocks.person).toHaveBeenCalledWith(FILE, "maria@chenbuilds.example");
    expect(screen.getByText("maria@chenbuilds.example")).toBeInTheDocument();
    expect(screen.getByText("maria.chen@example.com")).toBeInTheDocument();
    expect(screen.getAllByText("412").length).toBeGreaterThan(0);
  });

  it("draws the years of activity as one labelled chart", async () => {
    renderView();

    const chart = await screen.findByRole("img", {
      name: "Messages per year: 2019 has 14, 2020 has 22.",
    });
    expect(chart).toBeInTheDocument();
    expect(screen.getByText("First contact")).toBeInTheDocument();
    expect(screen.getByText("Last contact")).toBeInTheDocument();
  });

  it("shows the empty state when the backup has no people", async () => {
    mocks.people.mockResolvedValue([]);
    renderView();

    expect(await screen.findByText("No people yet")).toBeInTheDocument();
    expect(screen.getByText("People appear once mail is backed up.")).toBeInTheDocument();
  });

  it("opens another person when their row is picked", async () => {
    renderView();
    await screen.findByRole("heading", { name: "Maria Chen" });

    fireEvent.click(screen.getByRole("button", { name: /Dev Patel/ }));

    expect(await screen.findByRole("heading", { name: "Dev Patel" })).toBeInTheDocument();
    expect(mocks.person).toHaveBeenLastCalledWith(FILE, "dev@example.com");
  });

  it("sends a person to their mail and their attachments", async () => {
    const goTo = vi.fn();
    renderView({ goTo });
    await screen.findByRole("heading", { name: "Maria Chen" });

    fireEvent.click(screen.getByRole("button", { name: /Open their mail/ }));
    expect(goTo).toHaveBeenNthCalledWith(1, "mail", { from: "maria@chenbuilds.example" });

    fireEvent.click(screen.getByRole("button", { name: /Their attachments \(38\)/ }));
    expect(goTo).toHaveBeenNthCalledWith(2, "attachments", {
      from: "maria@chenbuilds.example",
    });
  });

  it("searches the people to merge with", async () => {
    renderView();
    await screen.findByRole("heading", { name: "Maria Chen" });

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Merge with another person/ }));

    const dialog = await screen.findByRole("dialog", { name: "Merge with another person" });
    const search = within(dialog).getByRole("textbox", { name: "Search people" });
    expect(within(dialog).getByRole("button", { name: /Dev Patel/ })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "dev@" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Dev Patel/ }));
    expect(within(dialog).getByRole("button", { name: "Merge" })).toBeEnabled();

    fireEvent.change(search, { target: { value: "nobody" } });
    expect(within(dialog).queryByRole("button", { name: /Dev Patel/ })).not.toBeInTheDocument();
    expect(within(dialog).getByText(/No one matches/)).toBeInTheDocument();
  });

  it("keeps the rows on screen while a new sort loads, then reorders them", async () => {
    renderView();
    const maria = await screen.findByRole("button", { name: /Maria Chen/ });

    /** @type {(rows: any) => void} */
    let answer = () => {};
    mocks.people.mockImplementationOnce(
      () => new Promise((resolve) => {
        answer = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("radio", { name: "Recent" }));
    await waitFor(() => expect(mocks.people).toHaveBeenCalledWith(FILE, { sort: "recent" }));

    // While the new order is on its way the list stays exactly as it was: no
    // spinner, no blank frame, and the sort control keeps its place.
    expect(screen.queryByRole("status", { name: "Loading people" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /Maria Chen|Dev Patel/ })).toHaveLength(2);

    // The answer moves the same rows into their new places; the elements are
    // not rebuilt, so the list animates the move instead of reloading.
    answer([PEOPLE[1], PEOPLE[0]]);
    await waitFor(() => {
      const rows = screen.getAllByRole("button", { name: /Maria Chen|Dev Patel/ });
      expect(rows[0]).toHaveAccessibleName(/Dev Patel/);
    });
    expect(screen.getAllByRole("button", { name: /Maria Chen|Dev Patel/ })[1]).toBe(maria);
  });

  it("paints the person from their row while the detail loads", async () => {
    renderView();
    await screen.findByRole("heading", { name: "Maria Chen" });

    /** @type {(person: any) => void} */
    let answer = () => {};
    mocks.person.mockImplementationOnce(
      () => new Promise((resolve) => {
        answer = resolve;
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Dev Patel/ }));

    // The name, addresses and counts come from the row that was just picked,
    // so the card never drops to a spinner between people.
    expect(await screen.findByRole("heading", { name: "Dev Patel" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading this person" })).toBeNull();

    answer(DETAIL["dev@example.com"]);
    expect(await screen.findByRole("img", { name: "Messages per year: 2020 has 31." }))
      .toBeInTheDocument();
  });
});
