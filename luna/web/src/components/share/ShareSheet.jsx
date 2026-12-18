import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Link2, Lock, Settings2, Trash2, UserPlus, Users } from "lucide-react";
import Share from "@libreloom/ui/components/common/ShareIcon.jsx";
import ModalCard, { NESTED_OVERLAY_CLASS } from "@libreloom/ui/components/cards/ModalCard.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import CopyableValue from "@libreloom/ui/components/ui/CopyableValue.jsx";
import Dropdown from "@libreloom/ui/components/common/Dropdown.jsx";
import InlineError from "@libreloom/ui/components/common/InlineError.jsx";
import Spinner from "@libreloom/ui/components/ui/Spinner.jsx";
import Toggle from "@libreloom/ui/components/common/Toggle.jsx";
import InlinePill from "@libreloom/ui/components/common/InlinePill.jsx";
import { TermHint, Tooltip } from "@libreloom/ui/components/ui/Tooltip.jsx";
import AddPersonModal from "./AddPersonModal.jsx";
import CreateLinkModal from "./CreateLinkModal.jsx";
import { useAuth } from "../../context/AuthContext";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { deleteJson, getJson, patchJson, apiErrorMessage } from "../../lib/api";
import {
  CAP,
  KIND_ALBUM,
  canMakeLinks,
  capsLabel,
  capsOptions,
  hasCap,
  joinShareCaps,
  splitShareCaps,
  subjectQuery,
  subjectKey,
} from "../../lib/access.js";
import { isFormFile } from "../../lib/fileKinds.js";
import { haptic } from "@libreloom/ui/utils/haptics.js";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";

const EMPTY_LIST = [];

// The roster fills in over the first frames instead of mounting in one commit.
// A subject shared with 30 people and 8 links is a 278-380ms task on the dev
// server (126ms in the built bundle) that lands on the dialog's first frame and
// eats its entrance. The first rows paint with the entrance, when the sheet is
// already at its viewport height, and the rest follow a few at a time below the
// fold — nothing the person can see moves.
const FIRST_ROWS = 5;
const ROWS_PER_FRAME = 2;

/**
 * How many of `total` rows to render right now. The first `FIRST_ROWS` mount
 * with the surface; the rest follow `ROWS_PER_FRAME` per painted frame, so a
 * frame never holds more than a couple of rows' worth of render.
 * @param {number} total
 * @returns {number}
 */
function useProgressiveRows(total) {
  const [shown, setShown] = useState(FIRST_ROWS);
  const painted = useRef(false);
  useEffect(() => {
    if (shown >= total) return undefined;
    /** @type {number} */
    let first = 0;
    /** @type {number} */
    let next = 0;
    const step = () => setShown((count) => Math.max(count, FIRST_ROWS) + ROWS_PER_FRAME);
    first = requestAnimationFrame(() => {
      if (painted.current) {
        step();
        return;
      }
      // The first rows have to be on screen before the rest joins them, so the
      // dialog measures its content once instead of twice.
      next = requestAnimationFrame(() => {
        painted.current = true;
        step();
      });
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(next);
    };
  }, [shown, total]);
  return Math.min(shown, total);
}

/**
 * One person's row. Memoized on the member object and primitive flags: the
 * sheet re-renders every time the roster grows a batch or one row's grant
 * changes, and rebuilding the other 29 rows' Dropdowns and Toggles for that
 * would cost more than the change itself.
 */
/** @type {import("react").NamedExoticComponent<{ member: any, isAlbum: boolean, isFile: boolean, canShare: boolean, options: any[], updating: boolean, removing: boolean, onUpdate: (id: any, caps: any) => void, onRemove: (id: any) => void }>} */
const MemberRow = memo(function MemberRow({
  member,
  isAlbum,
  isFile,
  canShare,
  options,
  updating,
  removing,
  onUpdate,
  onRemove,
}) {
  // The server decides manageability per row — never infer it from capability
  // math here (equal-cap peers can't retune each other, and a plain member
  // can't touch anyone's grant).
  const canManage = member.can_manage === true && canShare;
  const canRemove = member.can_remove === true;
  // The share bit rides alongside the content level — editing splits them so
  // the dropdown stays content-only.
  const grant = splitShareCaps(member.caps);
  const choices = canManage
    ? [...new Set([grant.content, ...options.map((o) => o.value)])].map((v) => ({
        value: v,
        label: capsLabel(v, { album: isAlbum, file: isFile }),
      }))
    : EMPTY_LIST;
  return (
    <div className="rounded-large-element surface-primary p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="font-mono text-secondary text-xs truncate">{member.name}</span>
          {canManage ? (
            <Dropdown
              options={choices}
              value={grant.content}
              onChange={(next) => {
                const joined = joinShareCaps(next, grant.share);
                if (joined !== member.caps) onUpdate(member.id, joined);
              }}
              disabled={updating}
              aria-label={`Access for ${member.name}`}
              bg="secondary"
            />
          ) : (
            <span className="text-secondary text-xs">
              {capsLabel(member.caps, { album: isAlbum, file: isFile })}
            </span>
          )}
        </div>
        {canRemove && (
          <Button
            size="iconSm"
            variant="danger"
            aria-label={`Remove access for ${member.name}`}
            loading={removing}
            onClick={() => onRemove(member.id)}
          >
            <Trash2 size={ICON_SIZE.xs} />
          </Button>
        )}
      </div>
      {canManage && (
        <Toggle
          surface="primary"
          checked={grant.share}
          disabled={updating}
          onChange={(next) => onUpdate(member.id, joinShareCaps(grant.content, next))}
          label="Can share"
          description="They can pass this access on and create links."
          className="mt-2"
        />
      )}
      {member.effective_caps && member.effective_caps !== member.caps && (
        <p className="text-secondary text-xs mt-1">
          With access from a folder or drive above this, they have: {capsLabel(member.effective_caps, { album: isAlbum, file: isFile })}.
        </p>
      )}
    </div>
  );
});

/**
 * One link's row, memoized for the same reason (CopyableValue is the expensive
 * part). Server-issued `can_manage` only — a URL's presence is already gated
 * the same way, but the flag is the contract, never inference from visible
 * fields.
 */
/** @type {import("react").NamedExoticComponent<{ link: any, isAlbum: boolean, isFile: boolean, directoryLoaded: boolean, nameById: Map<any, string>, onEdit: (link: any) => void, onRemove: (link: any) => void }>} */
const LinkRow = memo(function LinkRow({
  link,
  isAlbum,
  isFile,
  directoryLoaded,
  nameById,
  onEdit,
  onRemove,
}) {
  const canManage = link.can_manage === true;
  const url = canManage && link.url ? window.location.origin + link.url : null;
  return (
    <div className="rounded-large-element surface-primary p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-secondary text-xs min-w-0">
          {capsLabel(link.caps, { album: isAlbum, file: isFile })}
          {link.has_password ? " · Password" : " · Anyone with the link"}
          {" · "}
          {expiryLabel(link.expires_at)}
        </p>
        {canManage && (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="iconSm"
              variant="ghost"
              surface="primary"
              aria-label="Link settings"
              onClick={() => onEdit(link)}
            >
              <Settings2 size={ICON_SIZE.xs} />
            </Button>
            <Button
              size="iconSm"
              variant="danger"
              aria-label="Remove this link"
              onClick={() => onRemove(link)}
            >
              <Trash2 size={ICON_SIZE.xs} />
            </Button>
          </div>
        )}
      </div>
      {link.created_by && directoryLoaded && (
        <p className="mt-1 text-secondary text-xs" data-slot="link-maker">
          {nameById.has(link.created_by) ? (
            <>
              Made by <InlinePill>{nameById.get(link.created_by)}</InlinePill>
            </>
          ) : (
            "Made by a deleted account"
          )}
        </p>
      )}
      {url && (
        <CopyableValue
          className="mt-2"
          value={url}
          copyLabel="Copy link"
          ariaLabel="Share link address"
          surface="primary"
        />
      )}
    </div>
  );
});

function expiryLabel(expiresAt) {
  if (!expiresAt) return "never expires";
  const when = new Date(expiresAt * 1000);
  if (Number.isNaN(when.getTime())) return "expires";
  if (when.getTime() < Date.now()) return "expired";
  return `expires ${when.toLocaleDateString()}`;
}

function asList(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.items)) return data.items;
  if (data && Array.isArray(data.users)) return data.users;
  return EMPTY_LIST;
}

/** @param {{ label: string, onClick: () => void, surface?: "primary"|"secondary" }} props */
export function ShareButton({ label, onClick, surface = "secondary" }) {
  return (
    <Tooltip content="Share">
      <Button
        variant="ghost"
        surface={surface}
        size="iconSm"
        aria-label={`Sharing for ${label}`}
        onClick={onClick}
      >
        <Share size={ICON_SIZE.sm} />
      </Button>
    </Tooltip>
  );
}

ShareButton.propTypes = {
  label: PropTypes.string.isRequired,
  onClick: PropTypes.func.isRequired,
  surface: PropTypes.oneOf(["primary", "secondary"]),
};

/**
 * The universal share sheet — one surface for every shareable thing:
 * files, folders, whole drives, and albums. "People" holds Luna-user
 * members; "Links" holds public `/s/` links. Both use the same capability
 * vocabulary; the sheet only ever offers levels valid for this subject and
 * covered by the caller's own access.
 *
 * `startWithNewLink` opens straight into the new-link form, skipping the
 * sheet; closing that form closes the whole thing.
 *
 * @param {{
 *   subject: import("../../lib/access.js").ShareSubject | null,
 *   open?: boolean,
 *   startWithNewLink?: boolean,
 *   onClose: () => void,
 *   overlayClassName?: string,
 * }} props
 */
export default function ShareSheet(props) {
  return <ShareSheetSession key={JSON.stringify(subjectKey(props.subject))} {...props} />;
}

function ShareSheetSession({ subject, open = true, startWithNewLink = false, onClose, overlayClassName = undefined }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const [error, setError] = useState(null);
  const [creatingLink, setCreatingLink] = useState(startWithNewLink);
  const [editingLink, setEditingLink] = useState(null);
  const [removingLink, setRemovingLink] = useState(null);
  const [linkError, setLinkError] = useState(null);
  const [addingPerson, setAddingPerson] = useState(false);
  const [updatingId, setUpdatingId] = useState(null);
  const [parentSubject, setParentSubject] = useState(null);

  const key = subjectKey(subject);
  const stateQuery = useQuery({
    queryKey: ["access-subject", ...key],
    queryFn: ({ signal }) => getJson(`/api/v1/access/subject?${subjectQuery(subject)}`, { signal }),
    enabled: open && !!subject?.driveId,
    retry: false,
  });
  const directory = useQuery({
    queryKey: ["users-directory"],
    queryFn: ({ signal }) => getJson("/api/v1/users/directory", { signal }),
    enabled: open && !startWithNewLink,
    staleTime: 15_000,
    retry: false,
  });

  const data = stateQuery.data;
  const subj = data?.subject || null;
  const myCaps = data?.my_caps || "";
  // Managing the roster — adding people, retuning grants — needs the share
  // bit, not just content rights.
  const iCanShare = hasCap(myCaps, CAP.SHARE);
  // Links belong to the item: Read shows them all, Write (or the share
  // bit) makes and changes them. Each row's `can_manage` stays the word on
  // that link — a link wider than the caller's own access is out of reach.
  const iCanMakeLinks = canMakeLinks(myCaps);
  const isAlbum = subj?.kind === KIND_ALBUM;
  const isFile = subj?.is_file === true || subject?.isFile === true;
  const isForm = isFile && isFormFile(subj?.path || "");
  // Stable identity matters: it is a prop of every memoized member row.
  const memberOptions = useMemo(
    () => capsOptions({ kind: subj?.kind, isFile }, myCaps),
    [subj?.kind, isFile, myCaps],
  );
  const members = data?.members || EMPTY_LIST;
  const memberCount = typeof data?.member_count === "number" ? data.member_count : members.length;
  const links = data?.links || [];
  // People first, then links: the rows below the fold arrive a few frames after
  // the sheet has painted, so opening it never blocks on the whole roster.
  const shownRows = useProgressiveRows(members.length + links.length);
  const shownMembers = Math.min(members.length, shownRows);
  const shownLinks = Math.max(0, shownRows - members.length);
  // A private item (or one inside a private folder) takes nothing from
  // folders above it; Luna only sends the shares that still reach in.
  const isPrivate = subj?.private === true;
  // This folder is itself the boundary — vs. an ordinary thing inside one.
  const isPrivateFolder = subj?.private_folder === true;
  const inheritedMembers = data?.inherited_members || EMPTY_LIST;
  const inheritedLinks = data?.inherited_links || EMPTY_LIST;
  // A link belongs to the item and keeps working when the person who made
  // it loses access, so every row names its maker. A deleted account has no
  // directory entry; the fallback still says the maker is gone.
  const nameById = useMemo(() => new Map(
    asList(directory.data).map((person) => [
      person.id,
      person.display_name || person.username,
    ]),
  ), [directory.data]);
  // Unique parents carrying grants this subject inherits — deduped across
  // the member and link lists so one parent gets one button.
  const { parentSources, inspectableParents } = useMemo(() => {
    const parentByKey = new Map();
    for (const rows of [inheritedMembers, inheritedLinks]) {
      for (const row of rows) {
        const from = row.inherited_from;
        if (!from?.drive_id) continue;
        parentByKey.set(`${from.kind}:${from.drive_id}:${from.path}`, from);
      }
    }
    const parents = Array.from(parentByKey.values());
    return { parentSources: parents, inspectableParents: parents.filter((p) => p.can_inspect !== false) };
  }, [inheritedMembers, inheritedLinks]);

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["access-subject"] });
    queryClient.invalidateQueries({ queryKey: ["access-mine"] });
    queryClient.invalidateQueries({ queryKey: ["my-access"] });
    queryClient.invalidateQueries({ queryKey: ["photos-albums"] });
  };

  const updateMember = useMutation({
    mutationFn: (/** @type {{ id: string, caps: string }} */ vars) =>
      patchJson(`/api/v1/access/members/${vars.id}`, { caps: vars.caps }),
    onMutate: ({ id }) => setUpdatingId(id),
    onSuccess: () => {
      addToast({ type: "success", message: "Access updated." });
      invalidate();
      setError(null);
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't change that person's access. Try again."));
    },
    onSettled: () => setUpdatingId(null),
  });
  const removeMember = useMutation({
    mutationFn: (id) => deleteJson(`/api/v1/access/members/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Access removed." });
      invalidate();
    },
    onError: (err) => {
      haptic("error");
      setError(apiErrorMessage(err, "Couldn't remove that person's access. Try again."));
    },
  });
  const removeLink = useMutation({
    mutationFn: (id) => deleteJson(`/api/v1/access/links/${id}`),
    onSuccess: () => {
      addToast({ type: "success", message: "Link removed." });
      invalidate();
      setRemovingLink(null);
      setLinkError(null);
    },
    onError: (err) => {
      haptic("error");
      setLinkError(apiErrorMessage(err, "Couldn't remove that link."));
    },
  });

  // Stable row handlers: a fresh closure every render would defeat the memo on
  // every row, which is exactly the cost the progressive mount is avoiding.
  const updateMemberRef = useRef(updateMember.mutate);
  updateMemberRef.current = updateMember.mutate;
  const removeMemberRef = useRef(removeMember.mutate);
  removeMemberRef.current = removeMember.mutate;
  const onUpdateMember = useCallback((id, caps) => updateMemberRef.current({ id, caps }), []);
  const onRemoveMember = useCallback((id) => removeMemberRef.current(id), []);
  const onEditLink = useCallback((link) => {
    setLinkError(null);
    setEditingLink(link);
  }, []);
  const onRemoveLink = useCallback((link) => {
    setLinkError(null);
    setRemovingLink(link);
  }, []);

  // Admins already open ordinary items, so the server refuses a member row
  // for one there. A private item is the exception: Admins are people to
  // share with like anyone else.
  const { people, hasOthers, hasCandidates } = useMemo(() => {
    const memberUserIds = new Set(members.map((m) => m.user_id));
    const eligible = [];
    let hasOthers = false;
    let hasCandidates = false;
    for (const person of asList(directory.data)) {
      if (person.shareable === false || person.id === user?.id) continue;
      hasOthers = true;
      if (!isPrivate && person.admin === true) continue;
      hasCandidates = true;
      if (!memberUserIds.has(person.id)) eligible.push(person);
    }
    return { people: eligible, hasOthers, hasCandidates };
  }, [members, directory.data, user?.id, isPrivate]);
  const noPeopleToAdd = directory.isSuccess && people.length === 0;
  const sheetError =
    error ||
    (stateQuery.isError
      ? apiErrorMessage(stateQuery.error, "Couldn't load who has access. Try again.")
      : null);

  // Straight to the new-link form: the sheet stays hidden from the first
  // render, while the subject loads, so no flash of it shows. It only comes
  // back if the subject fails to load, to show that error.
  const linkOnly = startWithNewLink && !!subj && !stateQuery.isError;

  return (
    <>
      <ModalCard
        open={open && (!startWithNewLink || stateQuery.isError)}
        title="Sharing"
        onClose={onClose}
        overlayClassName={overlayClassName}
      >
        <div className="space-y-5" data-slot="share-sheet">
          {(subj?.name || subject?.name) && (
            <div className="rounded-large-element surface-primary p-3">
              <p className="text-xs font-mono">
                {isAlbum
                  ? "Album"
                  : isFile
                    ? "File"
                    : (subj?.path ?? subject?.path)
                      ? "Folder"
                      : "Drive"}
              </p>
              <p className="mt-1 font-mono text-base text-secondary break-all">
                {subj?.name || subject?.name}
              </p>
            </div>
          )}
          {isPrivate && (
            <p className="flex items-start gap-2 rounded-large-element surface-primary p-3 text-secondary text-sm" data-slot="private-note">
              <Lock size={ICON_SIZE.sm} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>
                {isPrivateFolder
                  ? "Private folder: only people added here can open it. Sharing a folder above it doesn't include it."
                  : "In a private folder: only people added to that folder can open this."}
              </span>
            </p>
          )}
          {parentSources.length > 0 && (
            <div className="space-y-2 rounded-large-element surface-primary p-3">
              <p className="text-secondary text-xs">
                {inheritedMembers.length > 0 &&
                  `${inheritedMembers.length} ${inheritedMembers.length === 1 ? "person" : "people"}`}
                {inheritedMembers.length > 0 && inheritedLinks.length > 0 && " and "}
                {inheritedLinks.length > 0 &&
                  `${inheritedLinks.length} ${inheritedLinks.length === 1 ? "link" : "links"}`}
                {" shared through "}
                {parentSources.map((p) => p.name).join(", ")}
              </p>
              {inspectableParents.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {inspectableParents.map((p) => (
                    <Button
                      key={`${p.kind}:${p.drive_id}:${p.path}`}
                      variant="outline"
                      surface="primary"
                      size="sm"
                      onClick={() =>
                        setParentSubject({
                          kind: p.kind,
                          driveId: p.drive_id,
                          path: p.path || "",
                          albumId: "",
                          name: p.name,
                        })
                      }
                    >
                      {inspectableParents.length === 1
                        ? "View parent shares"
                        : `View ${p.name} shares`}
                      <ChevronRight size={ICON_SIZE.sm} aria-hidden="true" />
                    </Button>
                  ))}
                </div>
              )}
            </div>
          )}
          {sheetError && <InlineError>{sheetError}</InlineError>}
          {stateQuery.isLoading && (
            <div className="flex items-center gap-2 py-2 text-primary" role="status">
              <Spinner size="sm" decorative />
              <p className="text-sm">Loading…</p>
            </div>
          )}

          {subj && (
            <div className="m-late space-y-5">
              <section className="space-y-2">
                <h3 className="font-mono text-primary text-sm">People</h3>
                {members.slice(0, shownMembers).map((m) => (
                  <MemberRow
                    key={m.id}
                    member={m}
                    isAlbum={isAlbum}
                    isFile={isFile}
                    canShare={iCanShare}
                    options={memberOptions}
                    updating={updatingId === m.id}
                    removing={removeMember.isPending && removeMember.variables === m.id}
                    onUpdate={onUpdateMember}
                    onRemove={onRemoveMember}
                  />
                ))}
                {!iCanShare ? (
                  // Without the share bit lunad keeps the roster back; the
                  // count still says whether anyone was added here.
                  members.length === 0 && (
                    <p className="text-primary text-xs" data-slot="people-count">
                      {memberCount === 0
                        ? "Nobody has been added here yet."
                        : `${memberCount} ${memberCount === 1 ? "person" : "people"} added here.`}
                    </p>
                  )
                ) : noPeopleToAdd ? (
                  <div className="space-y-3 rounded-large-element surface-primary p-3">
                    <p className="text-secondary text-sm">
                      {hasCandidates
                        ? "Everyone already has access."
                        : hasOthers
                          ? "Admins can already open everything except other people's private items."
                          : "No people to share with yet."}
                    </p>
                    {user?.role === "admin" && (
                      <Button variant="secondary" surface="primary" size="sm" asChild>
                        <Link to="/settings#users" onClick={onClose}>
                          <Users size={ICON_SIZE.sm} aria-hidden="true" />
                          Go to Users
                        </Link>
                      </Button>
                    )}
                  </div>
                ) : (
                  memberOptions.length > 0 && iCanShare && directory.isSuccess && (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        setError(null);
                        setAddingPerson(true);
                      }}
                    >
                      <UserPlus size={ICON_SIZE.sm} aria-hidden="true" />
                      Add a person
                    </Button>
                  )
                )}
              </section>

              <section className="space-y-2">
                <h3 className="font-mono text-primary text-sm">Links</h3>
                {links.length === 0 && !iCanMakeLinks && (
                  <p className="text-primary text-xs" data-slot="links-empty">No links yet.</p>
                )}
                {links.length > 0 && !iCanMakeLinks && !links.some((l) => l.can_manage === true) && (
                  <p className="text-primary text-xs" data-slot="links-read-note">
                    You have{" "}
                    <TermHint content="You can open this, but not change it. People with Write access can make and change links.">
                      Read
                    </TermHint>{" "}
                    access, so you can see these links but not change them.
                  </p>
                )}
                {links.slice(0, shownLinks).map((l) => (
                  <LinkRow
                    key={l.id}
                    link={l}
                    isAlbum={isAlbum}
                    isFile={isFile}
                    directoryLoaded={directory.isSuccess}
                    nameById={nameById}
                    onEdit={onEditLink}
                    onRemove={onRemoveLink}
                  />
                ))}
                {iCanMakeLinks && capsOptions({ kind: subj?.kind, isFile, isForm }, myCaps, { forLink: true }).length > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setError(null);
                      setCreatingLink(true);
                    }}
                  >
                    <Link2 size={ICON_SIZE.sm} aria-hidden="true" />
                    New link
                  </Button>
                )}
              </section>
            </div>
          )}
        </div>
      </ModalCard>
      {addingPerson && subj && (
        <AddPersonModal
          open
          subject={subj}
          people={people}
          options={memberOptions}
          hintFor={{ album: isAlbum, file: isFile, form: isForm }}
          overlayClassName={overlayClassName || NESTED_OVERLAY_CLASS}
          onClose={() => setAddingPerson(false)}
          onDone={() => {
            setAddingPerson(false);
            invalidate();
          }}
        />
      )}
      {creatingLink && subj && (
        <CreateLinkModal
          open
          subject={subj}
          myCaps={myCaps}
          overlayClassName={overlayClassName || NESTED_OVERLAY_CLASS}
          onClose={() => {
            setCreatingLink(false);
            if (linkOnly) onClose();
          }}
          onDone={() => {
            setCreatingLink(false);
            invalidate();
            if (linkOnly) onClose();
          }}
        />
      )}
      {editingLink && subj && (
        <CreateLinkModal
          open
          link={editingLink}
          subject={subj}
          myCaps={myCaps}
          overlayClassName={overlayClassName || NESTED_OVERLAY_CLASS}
          onClose={() => setEditingLink(null)}
          onDone={() => {
            setEditingLink(null);
            invalidate();
          }}
        />
      )}
      <ConfirmModal
        open={removingLink != null}
        title="Remove link?"
        variant="danger"
        confirmLabel="Remove link"
        loading={removeLink.isPending}
        error={linkError}
        overlayClassName={overlayClassName || NESTED_OVERLAY_CLASS}
        onClose={() => {
          setRemovingLink(null);
          setLinkError(null);
        }}
        onConfirm={() => removingLink && removeLink.mutate(removingLink.id)}
      >
        <p className="text-primary text-sm">
          Anyone using this link will lose access.
        </p>
      </ConfirmModal>
      {parentSubject && (
        <ShareSheet
          open
          subject={parentSubject}
          overlayClassName={NESTED_OVERLAY_CLASS}
          onClose={() => setParentSubject(null)}
        />
      )}
    </>
  );
}

ShareSheet.propTypes = {
  subject: PropTypes.shape({
    kind: PropTypes.string,
    driveId: PropTypes.string,
    path: PropTypes.string,
    albumId: PropTypes.string,
    name: PropTypes.string,
  }),
  open: PropTypes.bool,
  startWithNewLink: PropTypes.bool,
  onClose: PropTypes.func.isRequired,
  overlayClassName: PropTypes.string,
};

ShareSheetSession.propTypes = ShareSheet.propTypes;
