// One-time notices: something that happened once, about a drive. Everyone who
// can see the drive gets it, and each person dismisses it for themselves.
// Mirrors crates/lunad/src/notices.rs and api/notices.rs.
import { fail, get, post } from "../engine.js";
import { hasAnyAccessToDrive } from "../policy.js";

const nowSec = () => Math.floor(Date.now() / 1000);

const liveFor = (world, user, notice) =>
  (!notice.expires_at || notice.expires_at > nowSec()) &&
  !(world.noticeDismissals ?? []).some(
    (d) => d.notice_id === notice.id && d.user_id === user.id,
  ) &&
  (notice.drive_id
    ? hasAnyAccessToDrive(world, user, notice.drive_id)
    : notice.kind === "luna_updated" && user.role === "admin");

get("/api/v1/me/notices", ({ world, user }) =>
  (world.notices ?? [])
    .filter((notice) => liveFor(world, user, notice))
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
    .map((notice) => ({
      id: notice.id,
      kind: notice.kind,
      drive_id: notice.drive_id,
      drive_label: world.drives.find((d) => d.id === notice.drive_id)?.label ?? "",
      data: notice.data ?? {},
      created_at: notice.created_at,
    })));

post("/api/v1/me/notices/:id/dismiss", ({ world, user, params }) => {
  const notice = (world.notices ?? []).find((n) => n.id === params.id);
  if (!notice) return fail(404, "Luna doesn't know this notice.");
  if (notice.drive_id && !hasAnyAccessToDrive(world, user, notice.drive_id)) {
    return fail(403, "You don't have access to this notice.");
  }
  if (!notice.drive_id && (notice.kind !== "luna_updated" || user.role !== "admin")) {
    return fail(403, "You don't have access to this notice.");
  }
  world.noticeDismissals ??= [];
  if (!world.noticeDismissals.some((d) => d.notice_id === notice.id && d.user_id === user.id)) {
    world.noticeDismissals.push({
      notice_id: notice.id,
      user_id: user.id,
      dismissed_at: nowSec(),
    });
  }
  return { ok: true };
});
