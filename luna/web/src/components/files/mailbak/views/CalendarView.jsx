// The Calendar view: the events Luna found in calendar files (.ics) attached
// to the backed-up mail, as a month grid or an agenda list, with the picked
// event beside them. It only reads: nothing is added to any calendar.
import { useMemo, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Mail, RefreshCw } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { cn } from "@libreloom/ui/lib/utils.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import { useTimeFormat } from "../../../../hooks/useTimeFormat.jsx";
import SlidePages from "../../../common/SlidePages.jsx";
import ListRow from "../ListRow.jsx";
import { useEvents } from "../queries.js";
import { useIsMdUp } from "../useIsMdUp.js";

// The selected fill from FileRow.jsx: a little of the cell's own text colour
// mixed into the card colour. Only theme CSS vars are mixed here.
// color-scan: ignore-next-line mixes theme CSS vars only (no hardcoded hex)
const SELECTED_BG = "bg-[color-mix(in_oklab,currentColor_14%,var(--secondary))]";

// The month grid is always six weeks tall, so the card does not change height
// as the person steps through months.
const GRID_CELLS = 42;

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const MODES = [
  { value: "month", label: "Month" },
  { value: "agenda", label: "Agenda" },
];

// Event times are stored as the wall clock written in the invite. Show that
// clock, not the browser's, so a 09:30 Oslo event reads 09:30 everywhere.
const MONTH_YEAR = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const WEEKDAY_MONTH_DAY = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** A stable empty list, so an empty month does not rebuild the memos. */
const NO_EVENTS = [];

/**
 * @typedef {{
 *   id: number,
 *   title: string,
 *   starts: number,
 *   ends?: number | null,
 *   all_day?: boolean,
 *   location?: string,
 *   message_id?: number | null,
 *   source?: string,
 * }} MailbakEvent
 */

/** The event's calendar date: its stored wall clock is UTC, so use UTC parts. */
function startOfDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** The viewer's own calendar date, placed at UTC midnight so day keys compare. */
function localToday() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** A calendar date moved by whole days. */
function addDays(date, days) {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days),
  );
}

/** The Monday on or before the first of the month: the grid's first cell. */
function gridStart(month) {
  const first = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1));
  return addDays(first, -((first.getUTCDay() + 6) % 7));
}

/** A calendar day key (`2026-11-6`), so two events on one day group together. */
function dayKey(date) {
  return `${date.getUTCFullYear()}-${date.getUTCMonth()}-${date.getUTCDate()}`;
}

/** `Fri Nov 6`, with no comma between the weekday and the month. */
function dayLabel(date) {
  return WEEKDAY_MONTH_DAY.formatToParts(date)
    .filter((part) => part.type !== "literal")
    .map((part) => part.value)
    .join(" ");
}

/** The time of day, or `All day` for a whole-day event. */
function timeLabel(event, formatTime) {
  if (event.all_day) return "All day";
  const start = new Date(Number(event.starts) * 1000);
  return Number.isNaN(start.getTime()) ? "" : formatTime(start, { timeZone: "UTC" });
}

/** The day and time the event starts: `Fri Nov 6, 06:40` or `Fri Nov 6, 6:40 AM`. */
function startLabel(event, formatTime) {
  const start = new Date(Number(event.starts) * 1000);
  if (Number.isNaN(start.getTime())) return "";
  return event.all_day
    ? `${dayLabel(start)}, all day`
    : `${dayLabel(start)}, ${formatTime(start, { timeZone: "UTC" })}`;
}

/** The day key of an event, from its Unix start time. */
function eventDayKey(event) {
  return dayKey(new Date(Number(event.starts) * 1000));
}

/**
 * The Calendar view. The month grid shows up to two event chips a day; the
 * agenda lists the same events under a heading per day. On a phone the grid
 * only marks the days that have events, and the picked day's agenda opens
 * under it.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 * }} props
 */
export default function CalendarView({ file, canWrite: _canWrite, goTo }) {
  const isMdUp = useIsMdUp();
  const today = localToday();
  const todayKey = dayKey(today);
  const [month, setMonth] = useState(
    () => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)),
  );
  const [mode, setMode] = useState("month");
  const [selectedDay, setSelectedDay] = useState(
    /** @type {Date | null} */ (today),
  );
  const [selectedEvent, setSelectedEvent] = useState(
    /** @type {MailbakEvent | null} */ (null),
  );
  const [phoneEvent, setPhoneEvent] = useState(
    /** @type {MailbakEvent | null} */ (null),
  );

  const monthStart = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
  const eventsQuery = useEvents(
    file,
    Math.floor(monthStart.getTime() / 1000),
    Math.floor(nextMonth.getTime() / 1000),
  );

  const rawEvents = Array.isArray(eventsQuery.data) ? eventsQuery.data : NO_EVENTS;
  const events = useMemo(
    () => [...rawEvents].sort((a, b) => Number(a.starts) - Number(b.starts)),
    [rawEvents],
  );

  const byDay = useMemo(() => {
    /** @type {Map<string, MailbakEvent[]>} */
    const map = new Map();
    for (const event of events) {
      const key = eventDayKey(event);
      const list = map.get(key);
      if (list) list.push(event);
      else map.set(key, [event]);
    }
    return map;
  }, [events]);

  const dayGroups = useMemo(() => {
    /** @type {Array<{ key: string, starts: number, events: MailbakEvent[] }>} */
    const groups = [];
    for (const event of events) {
      const key = eventDayKey(event);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.events.push(event);
      else groups.push({ key, starts: Number(event.starts), events: [event] });
    }
    return groups;
  }, [events]);

  const selectedKey = selectedDay ? dayKey(selectedDay) : null;
  const selectedDayEvents = selectedKey ? byDay.get(selectedKey) || NO_EVENTS : NO_EVENTS;

  function goToday() {
    const now = localToday();
    setMonth(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
    setSelectedDay(now);
    setSelectedEvent(null);
    setMode("month");
  }

  function stepMonth(delta) {
    setMonth(
      (current) =>
        new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + delta, 1)),
    );
    setSelectedDay(null);
    setSelectedEvent(null);
  }

  /** A day cell was pressed: mark it, and show its first event on a wide screen. */
  function pickDay(cell) {
    setSelectedDay(startOfDay(cell));
    if (isMdUp) setSelectedEvent((byDay.get(dayKey(cell)) || NO_EVENTS)[0] || null);
  }

  function openEvent(event) {
    setSelectedDay(startOfDay(new Date(Number(event.starts) * 1000)));
    if (isMdUp) setSelectedEvent(event);
    else setPhoneEvent(event);
  }

  const header = (
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="min-w-0 flex-1 font-mono text-lg">{MONTH_YEAR.format(month)}</h3>
      <SegmentedControl
        aria-label="Calendar layout"
        surface="primary"
        options={MODES}
        value={mode}
        onChange={setMode}
      />
      <Button variant="outline" surface="primary" size="sm" onClick={goToday}>
        <CalendarDays size={ICON_SIZE.sm} aria-hidden="true" />
        Today
      </Button>
      <Button
        variant="ghost"
        surface="primary"
        size="icon"
        aria-label="Previous month"
        onClick={() => stepMonth(-1)}
      >
        <ChevronLeft size={ICON_SIZE.md} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        surface="primary"
        size="icon"
        aria-label="Next month"
        onClick={() => stepMonth(1)}
      >
        <ChevronRight size={ICON_SIZE.md} aria-hidden="true" />
      </Button>
    </div>
  );

  let body;
  if (eventsQuery.isPending) {
    body = (
      <div className="flex min-h-[30vh] items-center justify-center">
        <Spinner size="md" decorative />
      </div>
    );
  } else if (eventsQuery.isError) {
    body = (
      <PageNotice variant="error">
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1">
            {apiErrorMessage(eventsQuery.error, "Couldn't load the calendar.")}
          </p>
          <Button variant="outline" surface="primary" size="sm" onClick={() => eventsQuery.refetch()}>
            <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
            Retry
          </Button>
        </div>
      </PageNotice>
    );
  } else if (events.length === 0) {
    body = (
      <EmptyState
        icon={CalendarDays}
        title="No events"
        description="Events come from calendar files attached to your mail."
      />
    );
  } else {
    // Month and agenda are the pages of one selector, so they slide the way
    // the selector reads. Loading, error and empty above are shared states,
    // not pages, and stay outside the slide box.
    body = (
      <SlidePages
        pageKey={mode}
        position={mode === "agenda" ? 1 : 0}
        bleed={isMdUp ? "0px" : "calc(var(--spacing) * 3)"}
        className="min-h-0"
      >
        {mode === "agenda" ? (
          <AgendaList groups={dayGroups} selectedEvent={selectedEvent} onOpen={openEvent} />
        ) : (
          <>
            <MonthGrid
              month={month}
              byDay={byDay}
              todayKey={todayKey}
              selectedKey={selectedKey}
              isMdUp={isMdUp}
              onPickDay={pickDay}
            />
            {isMdUp ? null : (
              <DayAgenda
                day={selectedDay}
                events={selectedDayEvents}
                onOpen={openEvent}
              />
            )}
          </>
        )}
      </SlidePages>
    );
  }

  if (!isMdUp) {
    return (
      <div className="-mx-3 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto surface-primary px-3">
        {header}
        {body}
        <ModalCard
          open={phoneEvent != null}
          title={phoneEvent ? phoneEvent.title : undefined}
          onClose={() => setPhoneEvent(null)}
          overlayClassName={NESTED_OVERLAY_CLASS}
        >
          {phoneEvent ? (
            <EventDetail event={phoneEvent} goTo={goTo} showTitle={false} />
          ) : null}
        </ModalCard>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 gap-3 surface-primary">
      <div className="flex min-h-0 flex-[1.6] flex-col gap-3 overflow-y-auto">
        {header}
        {body}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto">
        {events.length === 0 ? null : selectedEvent ? (
          <Card>
            <EventDetail event={selectedEvent} goTo={goTo} />
          </Card>
        ) : (
          <EmptyState icon={CalendarDays} title="Pick an event" />
        )}
      </div>
    </div>
  );
}

/**
 * One month, Monday first, six weeks tall. A day inside the month is a
 * button; a day from the month before or after only shows its number.
 *
 * Today's marker is `border-primary`, the card's own text colour: on a
 * surface-secondary card `border-secondary` is the card's background.
 *
 * @param {{
 *   month: Date,
 *   byDay: Map<string, MailbakEvent[]>,
 *   todayKey: string,
 *   selectedKey: string | null,
 *   isMdUp: boolean,
 *   onPickDay: (day: Date) => void,
 * }} props
 */
function MonthGrid({ month, byDay, todayKey, selectedKey, isMdUp, onPickDay }) {
  const start = gridStart(month);
  const cells = Array.from({ length: GRID_CELLS }, (_, index) => addDays(start, index));
  const height = isMdUp ? "min-h-20" : "min-h-12";

  return (
    <Card padding={false}>
      <div className="grid grid-cols-7 gap-1 p-2">
        {WEEKDAYS.map((name) => (
          <div key={name} className="px-1 py-2 text-center font-mono text-xs">
            {name}
          </div>
        ))}
        {cells.map((cell) => {
          const key = dayKey(cell);
          const inMonth = cell.getUTCMonth() === month.getUTCMonth()
            && cell.getUTCFullYear() === month.getUTCFullYear();
          if (!inMonth) {
            return (
              <div
                key={key}
                className={cn("rounded-chip border-2 border-primary/10 p-1 text-sm", height)}
              >
                {cell.getUTCDate()}
              </div>
            );
          }
          const dayEvents = byDay.get(key) || NO_EVENTS;
          const isToday = key === todayKey;
          const isSelected = key === selectedKey;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={isSelected}
              aria-current={isToday ? "date" : undefined}
              onClick={() => {
                haptic("selection");
                onPickDay(cell);
              }}
              className={cn(
                "flex cursor-pointer flex-col gap-1 rounded-chip border-2 p-1 text-left m-state m-press-row",
                height,
                isToday ? "border-primary" : "border-primary/10",
                isSelected && cn(SELECTED_BG, "text-primary"),
              )}
            >
              <span className="text-sm">{cell.getUTCDate()}</span>
              {isMdUp ? (
                <>
                  {dayEvents.slice(0, 2).map((event) => (
                    <span
                      key={event.id}
                      className="min-w-0 truncate rounded-chip surface-primary px-1 text-xs"
                    >
                      {event.title}
                    </span>
                  ))}
                  {dayEvents.length > 2 ? (
                    <span className="text-xs">+{dayEvents.length - 2} more</span>
                  ) : null}
                </>
              ) : dayEvents.length > 0 ? (
                <span
                  aria-hidden="true"
                  className="mx-auto mt-auto size-1.5 rounded-pill surface-primary"
                />
              ) : null}
            </button>
          );
        })}
      </div>
    </Card>
  );
}

/**
 * The month's events under a heading per day, in start order.
 *
 * @param {{
 *   groups: Array<{ key: string, starts: number, events: MailbakEvent[] }>,
 *   selectedEvent: MailbakEvent | null,
 *   onOpen: (event: MailbakEvent) => void,
 * }} props
 */
function AgendaList({ groups, selectedEvent, onOpen }) {
  return (
    <div className="flex flex-col gap-4">
      {groups.map((group) => (
        <div key={group.key} className="flex flex-col gap-2">
          <div className="font-mono text-sm">
            {dayLabel(new Date(group.starts * 1000))}
          </div>
          {group.events.map((event) => (
            <EventRow
              key={event.id}
              event={event}
              selected={selectedEvent?.id === event.id}
              onOpen={onOpen}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * One day's events under the phone grid, with the day's own heading.
 *
 * @param {{
 *   day: Date | null,
 *   events: MailbakEvent[],
 *   onOpen: (event: MailbakEvent) => void,
 * }} props
 */
function DayAgenda({ day, events, onOpen }) {
  if (!day) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="font-mono text-sm">{dayLabel(day)}</div>
      {events.length === 0 ? (
        <div className="text-sm">No events on this day.</div>
      ) : (
        events.map((event) => <EventRow key={event.id} event={event} onOpen={onOpen} />)
      )}
    </div>
  );
}

/**
 * One event in the agenda or a day's list. ListRow already gives it the
 * selected fill and the press haptic.
 *
 * @param {{
 *   event: MailbakEvent,
 *   selected?: boolean,
 *   onOpen: (event: MailbakEvent) => void,
 * }} props
 */
function EventRow({ event, selected = false, onOpen }) {
  const { formatTime } = useTimeFormat();
  return (
    <ListRow
      selected={selected}
      onClick={() => onOpen(event)}
      title={event.title}
      subtitle={event.location || undefined}
      meta={timeLabel(event, formatTime)}
    />
  );
}

/**
 * Everything about one event. The phone shows it in a dialog, where the
 * dialog's own heading is the title.
 *
 * @param {{
 *   event: MailbakEvent,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 *   showTitle?: boolean,
 * }} props
 */
function EventDetail({ event, goTo, showTitle = true }) {
  const { formatTime } = useTimeFormat();
  return (
    <div className="space-y-3">
      {showTitle ? <h3 className="font-mono text-lg">{event.title}</h3> : null}
      <Card surface="primary" padding={false}>
        <div className="space-y-1 p-4">
          <div>{startLabel(event, formatTime)}</div>
          {event.source ? (
            <div className="text-sm">From an invite in {event.source}</div>
          ) : null}
        </div>
      </Card>
      {event.location ? (
        <Card surface="primary" padding={false}>
          <div className="p-4">
            <div className="text-sm">Where</div>
            <div>{event.location}</div>
          </div>
        </Card>
      ) : null}
      {event.message_id != null ? (
        <Button
          variant="outline"
          size="sm"
          disabled={!goTo}
          onClick={() => goTo?.("mail", { messageId: event.message_id })}
        >
          <Mail size={ICON_SIZE.sm} aria-hidden="true" />
          Open the message
        </Button>
      ) : null}
      <div className="text-sm">
        Events come from calendar files (.ics) attached to your mail. Luna only reads them.
      </div>
    </div>
  );
}
