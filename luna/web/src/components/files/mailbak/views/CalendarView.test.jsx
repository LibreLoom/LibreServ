import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import CalendarView from "./CalendarView.jsx";

const mocks = vi.hoisted(() => ({
  events: vi.fn(),
}));

vi.mock("../api.js", () => ({
  events: mocks.events,
}));

const FILE = { driveId: "d1", path: "Fastmail.lunamailbak" };

// The view opens on the current month, so the fixtures sit in it. Days 3 to 28
// exist in every month.
const TODAY = new Date();
const MONTH_LABEL = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
}).format(TODAY);

/** Unix seconds for an invite's wall-clock time on the current month. */
function at(day, hour, minute = 0) {
  return Math.floor(
    Date.UTC(TODAY.getFullYear(), TODAY.getMonth(), day, hour, minute) / 1000,
  );
}

const EVENTS = [
  {
    id: 1,
    title: "Dentist 9:30",
    starts: at(3, 9, 30),
    ends: at(3, 10, 15),
    all_day: false,
    location: "Bright Smile Dental, 4 Market Street",
    message_id: 21,
    source: "Appointment reminder",
  },
  {
    id: 2,
    title: "Flight to Oslo",
    starts: at(6, 6, 40),
    ends: at(6, 9, 40),
    all_day: false,
    location: "Gate B12, Terminal 2",
    message_id: 981,
    source: "Rail Co and Air Nord mail",
  },
  {
    id: 3,
    title: "Rail tickets",
    starts: at(6, 12),
    ends: at(6, 13),
    all_day: false,
    location: "Oslo Central",
    message_id: 982,
    source: "Rail Co",
  },
  {
    id: 4,
    title: "Team offsite",
    starts: at(14, 10),
    ends: at(14, 17),
    all_day: false,
    location: "The Old Mill, Room 2",
    message_id: 983,
    source: "Offsite plan",
  },
  {
    id: 5,
    title: "Dinner, Dev",
    starts: at(14, 18),
    ends: at(14, 20),
    all_day: false,
    location: "Dinner at ours",
    message_id: 984,
    source: "Offsite plan",
  },
  {
    id: 6,
    title: "Kitchen start",
    starts: at(14, 20, 30),
    ends: at(14, 22),
    all_day: false,
    location: "12 Orchard Road",
    message_id: 985,
    source: "Kitchen schedule",
  },
  {
    id: 7,
    title: "Hold: library",
    starts: at(27, 0),
    ends: at(27, 23, 59),
    all_day: true,
    location: "City Library",
    message_id: 986,
    source: "Library notice",
  },
];

function renderView(props = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <div className="surface-primary flex min-h-0 flex-1">
          <CalendarView file={FILE} {...props} />
        </div>
      </ToastProvider>
    </QueryClientProvider>,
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

beforeEach(() => {
  mocks.events.mockReset();
  mocks.events.mockResolvedValue(EVENTS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CalendarView", () => {
  it("draws the month's events and waits for a pick", async () => {
    renderView();

    expect(await screen.findByRole("heading", { name: MONTH_LABEL })).toBeInTheDocument();
    // The heading shows while the events load, so wait for the grid itself.
    expect(await screen.findByText("Mon")).toBeInTheDocument();
    expect(screen.getByText("Sun")).toBeInTheDocument();
    expect(screen.getByText("Dentist 9:30")).toBeInTheDocument();
    expect(screen.getByText("Flight to Oslo")).toBeInTheDocument();
    // Three events fall on one day: two chips and a count.
    expect(screen.getByText("+1 more")).toBeInTheDocument();
    expect(screen.getByText("Pick an event")).toBeInTheDocument();
  });

  it("opens a day's first event and links back to its message", async () => {
    const goTo = vi.fn();
    renderView({ goTo });

    fireEvent.click(await screen.findByRole("button", { name: /Flight to Oslo/ }));

    expect(screen.getByRole("heading", { name: "Flight to Oslo" })).toBeInTheDocument();
    expect(screen.getByText("From an invite in Rail Co and Air Nord mail")).toBeInTheDocument();
    expect(screen.getByText("Gate B12, Terminal 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open the message" }));
    expect(goTo).toHaveBeenCalledWith("mail", { messageId: 981 });
  });

  it("shows an invite's own wall-clock time, not the browser's", async () => {
    const starts = Math.floor(
      Date.UTC(TODAY.getFullYear(), TODAY.getMonth(), 6, 9, 30) / 1000,
    );
    mocks.events.mockResolvedValue([
      { id: 8, title: "Oslo standup", starts, all_day: false },
    ]);
    renderView();
    // The month grid shows titles only; the agenda rows list each event's
    // time, and that is the invite's own wall clock.
    fireEvent.click(await screen.findByRole("radio", { name: "Agenda" }));

    const wallClock = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "UTC",
    }).format(new Date(starts * 1000));
    expect((await screen.findAllByText(wallClock)).length).toBeGreaterThan(0);
  });

  it("switches to the agenda and opens one of its events", async () => {
    renderView();

    fireEvent.click(await screen.findByRole("radio", { name: "Agenda" }));

    // Agenda is the selector's other page: it slides in as its own page while
    // the month grid leaves, inert, so only the agenda page holds the row.
    const agenda = document.querySelector('[data-slide-page="agenda"]');
    await waitFor(() => expect(agenda).toHaveTextContent("Rail tickets"));
    const leaving = document.querySelector('[data-slide-page="month"]');
    if (leaving) expect(leaving).toHaveAttribute("inert");

    fireEvent.click(within(/** @type {HTMLElement} */ (agenda)).getByText("Rail tickets"));

    expect(screen.getByRole("heading", { name: "Rail tickets" })).toBeInTheDocument();
    expect(screen.getByText("From an invite in Rail Co")).toBeInTheDocument();
  });

  it("shows the empty state when the backup has no events", async () => {
    mocks.events.mockResolvedValue([]);
    renderView();

    expect(await screen.findByText("No events")).toBeInTheDocument();
    expect(
      screen.getByText("Events come from calendar files attached to your mail."),
    ).toBeInTheDocument();
  });

  it("shows a day's agenda on a phone and opens an event in a dialog", async () => {
    stubPhone();
    const goTo = vi.fn();
    renderView({ goTo });

    fireEvent.click(await screen.findByRole("button", { name: "6" }));

    expect(screen.getByText("Flight to Oslo")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Flight to Oslo"));

    expect(
      await screen.findByRole("heading", { name: "Flight to Oslo" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open the message" }));
    expect(goTo).toHaveBeenCalledWith("mail", { messageId: 981 });
  });
});
