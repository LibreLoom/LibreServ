import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Ellipsis, Mail, Merge, Paperclip, RefreshCw, Users, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import EmptyState from "@libreloom/ui/components/common/EmptyState.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import SegmentedControl from "@libreloom/ui/components/common/SegmentedControl.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { useFlipList } from "@libreloom/ui/motion/useFlip.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { apiErrorMessage } from "../../../../lib/api.js";
import * as api from "../api.js";
import Avatar from "../Avatar.jsx";
import ListRow from "../ListRow.jsx";
import SearchField from "../SearchField.jsx";
import { formatWhen } from "../format.js";
import { invalidateAll, usePeople, usePerson } from "../queries.js";
import useIsMdUp from "../useIsMdUp.js";

/**
 * @typedef {{
 *   key: string,
 *   name?: string,
 *   addrs?: string[],
 *   count?: number,
 *   attachments?: number,
 *   first?: number,
 *   last?: number,
 *   per_year?: Array<{ year: number, count: number }>,
 *   often_with?: Array<{ key: string, name?: string }>,
 * }} MailbakPerson
 */

const MONTH_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });

const SORTS = [
  { value: "count", label: "Volume" },
  { value: "recent", label: "Recent" },
  { value: "name", label: "A to Z" },
];

/** `Mar 2019`, or "" when the time is unknown. */
function monthYear(unix) {
  const seconds = Number(unix) || 0;
  if (seconds <= 0) return "";
  const at = new Date(seconds * 1000);
  return Number.isNaN(at.getTime()) ? "" : MONTH_YEAR.format(at);
}

/** The name to show for a person, falling back to their key. */
function personName(person) {
  return person?.name || person?.key || "";
}

function Loading({ label }) {
  return (
    <div className="flex min-h-[30vh] flex-1 items-center justify-center" role="status" aria-label={label}>
      <Spinner size="md" decorative />
    </div>
  );
}

function ErrorNotice({ error, fallback, onRetry }) {
  return (
    <PageNotice variant="error">
      <p>{apiErrorMessage(error, fallback)}</p>
      <Button variant="outline" surface="primary" size="sm" onClick={() => onRetry?.()}>
        <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
        Retry
      </Button>
    </PageNotice>
  );
}

/**
 * The People view: everyone the mailbox has written to or heard from, built
 * from the From, To and Cc headers. A person opens to counts, first and last
 * contact, their years of activity and the people they write with. Two people
 * can be merged by hand, linked mail and attachments are one click away.
 *
 * `initialKey` opens one person on arrival (a sender name in a message links
 * here); `goTo(view, params)` moves to Mail or Attachments with the person's
 * address in the `from` filter.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   canWrite?: boolean,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 *   initialKey?: string | null,
 * }} props
 */
export default function PeopleView({ file, canWrite = false, goTo, initialKey = null }) {
  const isMdUp = useIsMdUp();
  const [sort, setSort] = useState("count");
  const [selectedKey, setSelectedKey] = useState(initialKey);
  const peopleQuery = usePeople(file, { sort });
  const listRef = useRef(/** @type {HTMLDivElement|null} */ (null));
  // A new sort keeps the rows it already has and glides them into the new
  // order; the page never blanks to a spinner for it.
  const people = peopleQuery.data || [];
  useFlipList(listRef, people.map((person) => person.key).join("\u0000"));

  if (peopleQuery.isPending) return <Loading label="Loading people" />;
  if (peopleQuery.isError) {
    return (
      <ErrorNotice
        error={peopleQuery.error}
        fallback="Couldn't load the people list."
        onRetry={() => peopleQuery.refetch()}
      />
    );
  }

  if (people.length === 0) {
    return (
      <EmptyState
        icon={Users}
        title="No people yet"
        description="People appear once mail is backed up."
      />
    );
  }

  // Desktop keeps the detail filled, as in the sketch. The phone keeps the
  // list until a row is picked, so the back button has a job.
  const activeKey = selectedKey ?? (isMdUp ? people[0].key : null);

  const list = (
    <div className={isMdUp ? "flex min-h-0 w-72 shrink-0 flex-col gap-3" : "flex min-h-0 flex-col gap-3"}>
      <div className="flex items-center overflow-x-auto">
        <SegmentedControl
          aria-label="Sort people"
          layout="fit"
          surface="primary"
          value={sort}
          onChange={setSort}
          options={SORTS}
        />
      </div>
      <div ref={listRef} className="m-late flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
        {people.map((person) => (
          <ListRow
            key={person.key}
            flipKey={person.key}
            selected={person.key === activeKey}
            onClick={() => setSelectedKey(person.key)}
            leading={<Avatar name={personName(person)} />}
            title={personName(person)}
            meta={Number(person.count || 0).toLocaleString()}
          />
        ))}
      </div>
    </div>
  );

  if (!isMdUp) {
    if (!activeKey) {
      return <div className="flex min-h-0 flex-1 flex-col gap-3">{list}</div>;
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div>
          <Button
            variant="outline"
            surface="primary"
            size="sm"
            onClick={() => setSelectedKey(null)}
          >
            <ChevronLeft size={ICON_SIZE.sm} aria-hidden="true" />
            Back
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <PersonDetail
            file={file}
            personKey={activeKey}
            canWrite={canWrite}
            goTo={goTo}
            people={people}
            onSelectPerson={setSelectedKey}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 gap-3">
      {list}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto">
        <PersonDetail
          file={file}
          personKey={activeKey}
          canWrite={canWrite}
          goTo={goTo}
          people={people}
          onSelectPerson={setSelectedKey}
        />
      </div>
    </div>
  );
}

/**
 * One person in full, beside the list: who they are and what you can do with
 * their mail in the header, then their counts as one facts band, then their
 * activity year by year. Everything sits on the card's own surface, so the
 * numbers and the chart never fight an inverted panel.
 *
 * @param {{
 *   file: { driveId: string, path: string },
 *   personKey: string | null,
 *   canWrite: boolean,
 *   goTo?: (view: string, params?: Record<string, any>) => void,
 *   people: MailbakPerson[],
 *   onSelectPerson: (key: string | null) => void,
 * }} props
 */
function PersonDetail({ file, personKey, canWrite, goTo, people, onSelectPerson }) {
  const personQuery = usePerson(file, personKey);
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [mergeOpen, setMergeOpen] = useState(false);
  const [candidate, setCandidate] = useState(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef(null);
  const merge = useMutation({
    mutationFn: (/** @type {string[]} */ keys) => api.mergePeople(file, keys),
    onSuccess: async () => {
      await invalidateAll(queryClient, file);
      setMergeOpen(false);
      setCandidate(null);
      setQuery("");
      addToast({ type: "success", message: "People merged." });
      // The merged person may answer to either key; the refreshed list picks
      // the name and counts that survived.
      onSelectPerson(null);
    },
  });

  const closeMerge = () => {
    setMergeOpen(false);
    setCandidate(null);
    setQuery("");
    merge.reset();
  };

  const openMerge = () => {
    merge.reset();
    setCandidate(null);
    setQuery("");
    setMergeOpen(true);
  };

  if (personQuery.isError) {
    return (
      <ErrorNotice
        error={personQuery.error}
        fallback="Couldn't load this person."
        onRetry={() => personQuery.refetch()}
      />
    );
  }

  // The row that opened this person already carries the name, addresses and
  // counts, so the card paints from it at once and only the activity waits on
  // the detail request. A person reached from another person's list has no
  // row, and keeps the spinner until their detail arrives.
  const summary = people.find((other) => other.key === personKey);
  const person = personQuery.data ?? summary;
  if (!person) return <Loading label="Loading this person" />;

  const name = personName(person);
  const addrs = person.addrs?.length ? person.addrs : [person.key];
  const address = person.addrs?.[0] || person.key;
  const years = person.per_year || [];
  const oftenWith = person.often_with || [];
  const aliases = new Set([person.key, ...addrs]);
  const candidates = people.filter(
    (other) =>
      !aliases.has(other.key) && !(other.addrs || []).some((alias) => aliases.has(alias)),
  );
  // A name, an address, or part of either. The list can be long enough that
  // scrolling for one person is the slow way to merge.
  const term = query.trim().toLowerCase();
  const matches = term
    ? candidates.filter((other) =>
        [personName(other), other.key, ...(other.addrs || [])]
          .join(" ")
          .toLowerCase()
          .includes(term),
      )
    : candidates;

  return (
    <>
      <Card padding={false} className="min-h-full">
        <div className="flex flex-col gap-5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <Avatar name={name} size="lg" />
              <div className="min-w-0">
                <h3 className="truncate font-mono text-xl leading-tight">{name}</h3>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {addrs.map((addr) => (
                    <InlinePill key={addr}>{addr}</InlinePill>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => goTo?.("mail", { from: address })}
              >
                <Mail size={ICON_SIZE.sm} aria-hidden="true" />
                Open their mail
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => goTo?.("attachments", { from: address })}
              >
                <Paperclip size={ICON_SIZE.sm} aria-hidden="true" />
                Their attachments ({Number(person.attachments || 0).toLocaleString()})
              </Button>
              {canWrite && candidates.length > 0 ? (
                <Dropdown
                  className="shrink-0"
                  menu
                  menuLabel="Person actions"
                  icon={Ellipsis}
                  aria-label="More actions"
                  value=""
                  options={[
                    { value: "merge", label: "Merge with another person", icon: Users },
                  ]}
                  onChange={openMerge}
                />
              ) : null}
            </div>
          </div>

          <dl className="grid grid-cols-1 divide-y divide-primary/10 border-y border-primary/10 py-2 sm:grid-cols-3 sm:divide-x sm:divide-y-0 sm:py-4">
            <Fact label="Messages" value={Number(person.count || 0).toLocaleString()} />
            <Fact label="First contact" value={monthYear(person.first) || "Unknown"} />
            <Fact label="Last contact" value={formatWhen(person.last) || "Unknown"} />
          </dl>

          {years.length > 0 ? <MessagesPerYear years={years} /> : null}

          {oftenWith.length > 0 ? (
            <section className="m-late flex flex-col gap-2 border-t border-primary/10 pt-4">
              <h4 className="text-sm">Often in the same mail</h4>
              <div className="flex flex-wrap gap-2">
                {oftenWith.map((other) => (
                  <Button
                    key={other.key}
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      // The detail follows the key even when the list has no
                      // row for this contact.
                      onSelectPerson(other.key);
                    }}
                  >
                    {other.name || other.key}
                  </Button>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </Card>

      <ModalCard
        open={mergeOpen}
        title="Merge with another person"
        overlayClassName={NESTED_OVERLAY_CLASS}
        initialFocusRef={searchRef}
        onClose={closeMerge}
        footer={(
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="outline"
              surface="secondary"
              size="sm"
              onClick={closeMerge}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
            <Button
              variant="primary"
              surface="secondary"
              size="sm"
              loading={merge.isPending}
              disabled={!candidate}
              onClick={() => {
                if (candidate) merge.mutate([person.key, candidate]);
              }}
            >
              <Merge size={ICON_SIZE.sm} aria-hidden="true" />
              Merge
            </Button>
          </div>
        )}
      >
        <div className="space-y-4">
          <p className="text-sm">Pick someone to add to this person. This person's name stays.</p>
          <SearchField
            inputRef={searchRef}
            value={query}
            onChange={setQuery}
            label="Search people"
            placeholder="Search by name or address"
            surface="secondary"
          />
          <Card surface="primary" padding={false}>
            <div className="max-h-72 space-y-2 overflow-y-auto overscroll-contain p-2">
              {matches.length > 0 ? (
                matches.map((other) => {
                  const otherName = personName(other);
                  const otherAddr = other.addrs?.[0] || other.key;
                  return (
                    <ListRow
                      key={other.key}
                      selected={other.key === candidate}
                      onClick={() => setCandidate(other.key)}
                      leading={<Avatar name={otherName} />}
                      title={otherName}
                      subtitle={
                        otherAddr.toLowerCase() === otherName.toLowerCase() ? undefined : otherAddr
                      }
                      meta={Number(other.count || 0).toLocaleString()}
                    />
                  );
                })
              ) : (
                <p className="px-2 py-3 text-sm">
                  No one matches “{query.trim()}”. Try another name or address.
                </p>
              )}
            </div>
          </Card>
          {merge.isError ? (
            <PageNotice variant="error">
              {apiErrorMessage(merge.error, "Couldn't merge these people.")}
            </PageNotice>
          ) : null}
        </div>
      </ModalCard>
    </>
  );
}

function Fact({ label, value }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 py-2 sm:block sm:px-4 sm:py-0 sm:first:pl-0 sm:last:pr-0">
      <dt className="text-sm">{label}</dt>
      <dd className="min-w-0 truncate font-mono text-lg sm:mt-1">{value}</dd>
    </div>
  );
}

/**
 * One row per year, oldest first, with a bar scaled to the busiest year and
 * the count at the end of the line. The chart is drawn, so its label carries
 * the years and their counts for a screen reader.
 *
 * @param {{ years: Array<{ year: number, count: number }> }} props
 */
function MessagesPerYear({ years }) {
  const rows = years
    .map((entry) => ({ year: Number(entry.year) || 0, count: Number(entry.count) || 0 }))
    .sort((a, b) => a.year - b.year);
  const max = Math.max(...rows.map((row) => row.count), 1);
  const summary = rows.map((row) => `${row.year} has ${row.count.toLocaleString()}`).join(", ");

  return (
    <section className="m-late flex flex-col gap-2">
      <h4 className="text-sm">Messages per year</h4>
      <div
        role="img"
        aria-label={`Messages per year: ${summary}.`}
        className="flex flex-col gap-2"
      >
        {rows.map((row) => (
          <div
            key={row.year}
            className="flex items-center gap-3"
            title={`${row.year}: ${row.count.toLocaleString()}`}
          >
            <span className="w-10 shrink-0 text-sm tabular-nums">{row.year}</span>
            <span className="h-2.5 min-w-0 flex-1">
              <span
                className="block h-full min-w-1 rounded-pill bg-current"
                style={{ width: `${Math.max(2, Math.round((row.count / max) * 100))}%` }}
              />
            </span>
            <span className="w-14 shrink-0 text-right text-sm tabular-nums">
              {row.count.toLocaleString()}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

