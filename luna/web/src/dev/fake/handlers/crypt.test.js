import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld, drive, summary, user as makeUser } from "../world.js";
import { PASSWORD, ENCRYPTED_MESSAGE, encryptDrive } from "./crypt.js";
import { seedRun } from "./format.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

const UNKNOWN_DRIVE = "Luna can't find this drive. Make sure it is plugged in, or unplug it and plug it in again.";

/** @param {(world: any) => void} [seed] */
function startFake(seed) {
  const world = createWorld(seed);
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

const postJson = (path, body = {}) =>
  window.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const second = (w) => {
  w.drives.push(drive({ id: "d2", label: "Backup drive" }));
  w.summaries.d2 = summary("d2", { shortcuts: [] });
  w.fs = { ...(w.fs || {}), d2: { nodes: {}, trash: [] } };
};

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake encrypted drives", () => {
  it("a closed encrypted row is disconnected and its stick is locked on detected", async () => {
    startFake((w) => encryptDrive(w, "d1", { model: "Samsung portable SSD", size_bytes: 500_000_000_000 }));

    const [row] = await (await window.fetch("/api/v1/drives")).json();
    expect(row).toMatchObject({ encrypted: true, state: "missing", mounted: false, mount_point: "" });
    expect(row).not.toHaveProperty("locked");

    const detected = await (await window.fetch("/api/v1/drives/detected")).json();
    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({ name: "sdd1", model: "Samsung portable SSD", encrypted: true, locked: true, fs_type: "crypto_LUKS" });
    expect(detected[0]).not.toHaveProperty("password");
    expect(detected[0]).not.toHaveProperty("marker_id");
    expect(detected[0]).not.toHaveProperty("volume_label");

    // A disconnected drive is unknown to the file routes, not "locked".
    const files = await window.fetch("/api/v1/drives/d1/files?path=");
    expect(files.status).toBe(404);
    expect(await files.json()).toEqual({ error: UNKNOWN_DRIVE, code: "unknown_drive" });

    const state = await (await window.fetch("/api/v1/drives/d1/encryption")).json();
    expect(state).toMatchObject({ status: "disconnected", unlocked: false, present: false, can_protect: false, encrypted: true });
    expect(state).not.toHaveProperty("locked");
    expect(await (await window.fetch("/api/v1/drives/d1/summary")).json()).toMatchObject({ mounted: false, total_bytes: null });
    // Search and recents never show files from a closed container.
    expect((await (await window.fetch("/api/v1/search?q=Shopping")).json()).hits).toEqual([]);
  });

  it("the physical unlock opens the remembered drive and lock returns its stick to detected", async () => {
    startFake((w) => encryptDrive(w, "d1", { model: "Samsung portable SSD", size_bytes: 500_000_000_000 }));

    // The old id-keyed unlock route is gone.
    expect((await postJson("/api/v1/drives/d1/unlock", { password: PASSWORD })).status).toBe(404);

    const res = await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, drive_id: "d1", label: "Family photos", added: false });

    const [open] = await (await window.fetch("/api/v1/drives")).json();
    expect(open).toMatchObject({ encrypted: true, state: "as_is", mounted: true, mount_point: "/mnt/d1" });
    expect(open).not.toHaveProperty("locked");
    expect(await (await window.fetch("/api/v1/drives/detected")).json()).toEqual([]);
    expect((await window.fetch("/api/v1/drives/d1/files?path=")).status).toBe(200);
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "unlocked", unlocked: true, present: true });

    expect((await postJson("/api/v1/drives/d1/lock")).status).toBe(200);
    const [closed] = await (await window.fetch("/api/v1/drives")).json();
    expect(closed).toMatchObject({ encrypted: true, state: "missing", mounted: false, mount_point: "" });
    expect((await window.fetch("/api/v1/drives/d1/files?path=")).status).toBe(404);
    const detected = await (await window.fetch("/api/v1/drives/detected")).json();
    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({ name: "sdd1", locked: true, encrypted: true, fs_type: "crypto_LUKS" });
    expect(detected[0]).not.toHaveProperty("password");
  });

  it("ejecting an encrypted drive closes it and returns the stick to detected", async () => {
    const world = startFake((w) => encryptDrive(w, "d1", { open: true }));

    expect((await postJson("/api/v1/drives/d1/eject")).status).toBe(200);
    const [row] = await (await window.fetch("/api/v1/drives")).json();
    expect(row).toMatchObject({ state: "missing", mounted: false, mount_point: "" });
    const detected = await (await window.fetch("/api/v1/drives/detected")).json();
    expect(detected).toHaveLength(1);
    expect(detected[0]).toMatchObject({ name: "sdd1", locked: true, encrypted: true });
    expect(world.detected[0]).toMatchObject({ marker_id: "d1", volume_label: "Family photos", password: PASSWORD });

    // Unlocking from Locked drives brings the same drive right back.
    const back = await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD });
    expect(await back.json()).toEqual({ ok: true, drive_id: "d1", label: "Family photos", added: false });
    expect(await (await window.fetch("/api/v1/drives/detected")).json()).toEqual([]);
  });

  it("an unregistered locked stick is unlocked and added as a new drive", async () => {
    const world = startFake((w) => {
      w.detected = [{ name: "sdq", model: "WD Elements drive", size_bytes: 500_000_000_000, fs_type: "crypto_LUKS", encrypted: true, locked: true, volume_label: "Family vault" }];
    });

    const wrong = await postJson("/api/v1/drives/sdq/unlock-and-add", { password: "nope" });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: "wrong_password", locked_out: false });

    const res = await postJson("/api/v1/drives/sdq/unlock-and-add", { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, drive_id: "d2", label: "Family vault", added: true });
    const drives = await (await window.fetch("/api/v1/drives")).json();
    expect(drives.find((d) => d.id === "d2")).toMatchObject({ label: "Family vault", encrypted: true, state: "as_is", mounted: true, mount_point: "/mnt/d2" });
    expect(world.detected).toHaveLength(0);
  });

  it("unlocking a moved stick matches its marker_id, keeps the row's label and adds nothing", async () => {
    const world = startFake((w) => {
      encryptDrive(w, "d1", { open: true });
      w.detected = [{ name: "sdq", model: "Portable SSD", size_bytes: 500_000_000_000, fs_type: "crypto_LUKS", encrypted: true, locked: true, marker_id: "d1", volume_label: "Family vault" }];
    });

    const res = await postJson("/api/v1/drives/sdq/unlock", { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, drive_id: "d1", label: "Family photos", added: false });
    expect(world.drives.filter((d) => d.id === "d1")).toHaveLength(1);
    expect(world.drives[0]).toMatchObject({ label: "Family photos", device: "sdq", encrypted: true, state: "as_is", mounted: true });
  });

  it("empty passwords, unknown sticks, foreign LUKS and busy sticks answer as lunad does", async () => {
    const world = startFake((w) => { encryptDrive(w, "d1"); });

    const empty = await postJson("/api/v1/drives/sdd1/unlock", { password: "" });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe("Enter this drive's password.");

    const missing = await postJson("/api/v1/drives/sdz/unlock", { password: PASSWORD });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("Luna can't see this drive. Plug it in and try again.");

    // A foreign LUKS container opens but has no Luna identity: no wrong-password count.
    world.detected.push({ name: "sdq", model: "Foreign drive", size_bytes: 100_000_000_000, fs_type: "crypto_LUKS", encrypted: true, locked: true, no_marker: true });
    expect((await postJson("/api/v1/drives/sdq/unlock", { password: "nope" })).status).toBe(401);
    expect(world.unlockTries["u1:sdq"].count).toBe(1);
    const foreign = await postJson("/api/v1/drives/sdq/unlock", { password: PASSWORD });
    expect(foreign.status).toBe(400);
    expect(await foreign.json()).toEqual({ error: "This encrypted drive doesn't have a Luna identity inside it. Erase it to set it up here." });
    expect(world.unlockTries["u1:sdq"].count).toBe(1);

    // A stick being erased is busy.
    seedRun(world, { device: "sdd1", driveId: "d1", encrypted: true });
    const busy = await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD });
    expect(busy.status).toBe(409);
    expect((await busy.json()).code).toBe("drive_busy");
  });

  it("five wrong passwords lock the person out per user and physical stick", async () => {
    const world = startFake((w) => encryptDrive(w, "d1"));
    for (let i = 1; i <= 5; i += 1) {
      const res = await postJson("/api/v1/drives/sdd1/unlock", { password: "nope" });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.locked_out).toBe(i === 5);
      if (i === 5) expect(body.error).toBe("That password didn't work. Too many wrong tries, so wait a few minutes before trying again.");
    }
    const out = await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD });
    expect(out.status).toBe(429);
    expect(await out.json()).toEqual({ error: "Too many wrong tries. Wait a few minutes, then try again.", code: "too_many_tries" });

    // Another person's tries are separate.
    world.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "admin" }));
    world.sessionUserId = "u2";
    expect((await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD })).status).toBe(200);
  });

  it("a Member gets 403 from unlocking a stick and from locking a drive", async () => {
    const world = startFake((w) => {
      encryptDrive(w, "d1", { model: "Samsung portable SSD", size_bytes: 500_000_000_000 });
      w.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
      w.sessionUserId = "u2";
    });

    const unlock = await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD });
    expect(unlock.status).toBe(403);
    expect(await unlock.json()).toEqual({ error: "Only an Admin can unlock this drive." });

    world.sessionUserId = "u1";
    expect((await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD })).status).toBe(200);

    world.sessionUserId = "u2";
    const lock = await postJson("/api/v1/drives/d1/lock");
    expect(lock.status).toBe(403);
    expect(await lock.json()).toEqual({ error: "Only an Admin can lock this drive." });

    world.sessionUserId = "u1";
    expect((await postJson("/api/v1/drives/d1/lock")).status).toBe(200);
  });

  it("reports statuses and the empty password, formatting and unavailable cases", async () => {
    const world = startFake();
    const plain = await (await window.fetch("/api/v1/drives/d1/encryption")).json();
    expect(plain).toMatchObject({ drive_id: "d1", label: "Family photos", encrypted: false, unlocked: false, present: true, status: "not_encrypted", can_protect: true });
    expect(plain).not.toHaveProperty("locked");

    encryptDrive(world, "d1", { open: true });
    /** @type {any} */ (world.drives[0]).mountBroken = true;
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "disconnected", unlocked: false, present: false });

    /** @type {any} */ (world.drives[0]).mountBroken = false;
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "unlocked", unlocked: true, present: true });

    seedRun(world, { device: "sdd1", driveId: "d1", encrypted: true });
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "formatting", unlocked: false });
  });

  it("a busy drive refuses to lock", async () => {
    startFake((w) => { encryptDrive(w, "d1", { open: true }); w.drives[0].lockBusy = true; });
    const res = await postJson("/api/v1/drives/d1/lock");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("drive_busy");
  });

  it("changing the password updates the stick that locking later puts on detected", async () => {
    const world = startFake((w) => encryptDrive(w, "d1", { open: true }));
    expect((await postJson("/api/v1/drives/d1/password", { current_password: "wrong", new_password: "brand-new-pass-2" })).status).toBe(401);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: PASSWORD, new_password: "" })).status).toBe(400);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: PASSWORD, new_password: "short" })).status).toBe(200);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: "short", new_password: "brand-new-pass-2" })).status).toBe(200);

    expect((await postJson("/api/v1/drives/d1/lock")).status).toBe(200);
    expect(world.detected[0].password).toBe("brand-new-pass-2");
    expect((await postJson("/api/v1/drives/sdd1/unlock", { password: PASSWORD })).status).toBe(401);
    expect((await postJson("/api/v1/drives/sdd1/unlock", { password: "brand-new-pass-2" })).status).toBe(200);

    // Closed rows can't change their password.
    expect((await postJson("/api/v1/drives/d1/lock")).status).toBe(200);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: "brand-new-pass-2", new_password: "another-pass-3" })).status).toBe(400);
  });

  it("says why a plain drive can't be protected", async () => {
    startFake((w) => { w.drives[0].mock = true; });
    const mock = await (await window.fetch("/api/v1/drives/d1/encryption")).json();
    expect(mock.can_protect).toBe(false);
    expect(mock.cant_protect_reason).toBe("This is a test drive made from a folder. A folder can't be protected with a password.");
    startFake((w) => { w.drives[0].missingTool = "cryptsetup"; });
    const tool = await (await window.fetch("/api/v1/drives/d1/encryption")).json();
    expect(tool.can_protect).toBe(false);
    expect(tool.cant_protect_reason).toContain("cryptsetup");
  });

  it("an encrypted detected stick inspects as locked, not as needing setup", async () => {
    startFake((w) => { w.detected = [{ name: "sdq", model: "WD Elements drive", encrypted: true, locked: true, fs_type: "crypto_LUKS", volume_label: "Family vault" }]; });
    const inspect = await postJson("/api/v1/drives/sdq/inspect");
    expect(await inspect.json()).toMatchObject({ encrypted: true, needs_setup: false, readable: false, can_protect: true, entries: [] });
    const peek = await (await window.fetch("/api/v1/drives/sdq/peek")).json();
    expect(peek).toMatchObject({ encrypted: true, needs_setup: false, readable: false, sample: [] });
    const adopt = await postJson("/api/v1/drives/sdq/adopt", { label: "Family" });
    expect(adopt.status).toBe(400);
    expect((await adopt.json()).error).toBe(ENCRYPTED_MESSAGE);
  });

  it("backup routes treat a closed backup drive as not connected, not locked", async () => {
    const world = startFake((w) => {
      second(w);
      encryptDrive(w, "d2", { model: "Backup drive", size_bytes: 128_000_000_000 });
      w.backups = [{
        id: "b1", kind: "drive", source_drive: "d1", source_drive_name: "Family photos", source_path: "Documents", source_name: "Documents",
        target_drive: "d2", target_drive_name: "Backup drive", state: "ok", status: "active", stop_reason: "", last_ok_at: 1, last_error: "",
        hard: false, source_missing: false, first_done: true, created_by: "u1", can_delete: true, created_at: 1, private_owner: "",
      }];
    });

    const list = await window.fetch("/api/v1/drives/d2/backups");
    expect(list.status).toBe(409);
    expect((await list.json()).error).toBe("Connect that drive to see its backups.");

    const refused = await postJson("/api/v1/backups", { source_drive_id: "d1", source_path: "Documents", target_drive_id: "d2" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("Connect Backup drive first, then try again.");

    const backups = await (await window.fetch("/api/v1/backups")).json();
    expect(backups[0]).toMatchObject({ paused: null, locked_drive_names: [] });
    expect(world.backups).toHaveLength(1);
  });
});
