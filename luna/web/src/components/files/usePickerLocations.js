import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { getDrives, getJson } from "../../lib/api.js";
import { useFileSource } from "../../lib/fileSource.jsx";
import { useOptionalAuth } from "../../context/AuthContext.jsx";
import { isPresentDrive, isWritableDrive } from "../../lib/drives.js";
import { memberReadableRoots, memberWritableRoots } from "../../lib/shareTree.js";

const NO_DRIVES = [];

/**
 * Locations the picker may browse.
 *
 * A signed-in member sees the readable (or writable) roots their access rows
 * allow; an Admin sees present drives. A guest sees only the drives the
 * caller passed, which the share source already scopes to the link. Folder
 * destinations ask for write access; file pickers ask for view access and
 * keep read-only shares and single-file shares.
 *
 * @param {{
 *   open?: boolean,
 *   drives?: Array<{ id: string, label: string, state?: string, mounted?: boolean }>,
 *   writable?: boolean,
 * }} [opts]
 */
export function usePickerLocations({ open = true, drives = NO_DRIVES, writable = false } = {}) {
  const user = useOptionalAuth()?.user;
  const source = useFileSource();
  // A signed-in person opening a share link still browses only that share.
  const rooted = Boolean(user) && source.guest !== true;
  const isAdmin = rooted && user?.role === "admin";

  const access = useQuery({
    queryKey: ["my-access"],
    queryFn: ({ signal }) => getJson("/api/v1/me/access", { signal }),
    enabled: open && rooted && !isAdmin,
  });
  const drivesQuery = useQuery({
    queryKey: ["drives"],
    queryFn: getDrives,
    enabled: open && rooted,
  });

  const memberDrives = useMemo(
    () => (rooted && Array.isArray(drivesQuery.data)
      ? drivesQuery.data.filter(isPresentDrive)
      : NO_DRIVES),
    [rooted, drivesQuery.data],
  );
  const guestDrives = useMemo(() => {
    if (rooted) return NO_DRIVES;
    return (drives || []).filter((drive) => (
      drive.state !== "missing"
      && drive.state !== "ejected"
      && drive.state !== "failed"
      && drive.state !== "readonly"
    ));
  }, [rooted, drives]);

  const roots = useMemo(() => {
    if (!rooted) return null;
    if (!Array.isArray(drivesQuery.data)) return null;
    if (!isAdmin && !access.data) return null;
    const accessRows = isAdmin ? drivesQuery.data : access.data;
    if (isAdmin) {
      return memberDrives
        .filter((drive) => !writable || isWritableDrive(drive))
        .map((drive) => ({ driveId: drive.id, path: "", label: drive.label }));
    }
    const present = new Set(memberDrives.map((drive) => drive.id));
    const isPresent = (id) => present.has(id);
    const labels = new Map(memberDrives.map((drive) => [drive.id, drive.label]));
    const labelFor = (id) => labels.get(id) || id;
    return writable
      ? memberWritableRoots(accessRows, isPresent, labelFor)
      : memberReadableRoots(accessRows, isPresent, labelFor);
  }, [rooted, isAdmin, drivesQuery.data, access.data, memberDrives, writable]);

  return {
    rooted,
    isAdmin,
    accessRows: access.data || null,
    presentDrives: memberDrives,
    guestDrives,
    roots,
    loading: rooted && roots === null,
  };
}
