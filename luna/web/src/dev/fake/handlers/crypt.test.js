import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld, user as makeUser } from "../world.js";
import { DRIVE_LOCKED } from "./files.js";
import { PASSWORD, encryptDrive } from "./crypt.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

/** @param {(world: any) => void} [seed] */
function startFake(seed) {
  const world = createWorld(seed);
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

const postJson = (path, body = {}) =>
  window.fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake encrypted drives", () => {
  it("a locked drive is natively unmounted and the files routes answer 423", async () => {
    startFake((w) => encryptDrive(w, "d1"));
    const [drive] = await (await window.fetch("/api/v1/drives")).json();
    expect(drive).toMatchObject({ encrypted: true, locked: true, mounted: false, mount_point: "" });
    const files = await window.fetch("/api/v1/drives/d1/files?path=");
    expect(files.status).toBe(423);
    expect(await files.json()).toEqual({ error: DRIVE_LOCKED, code: "drive_locked" });
    const state = await (await window.fetch("/api/v1/drives/d1/encryption")).json();
    expect(state).toMatchObject({ status: "locked", locked: true, unlocked: false, can_protect: false });
    expect(await (await window.fetch("/api/v1/drives/d1/summary")).json()).toMatchObject({ mounted: false, total_bytes: null });
    // Search and recents never show files from a closed container.
    expect((await (await window.fetch("/api/v1/search?q=Shopping")).json()).hits).toEqual([]);
  });

  it("the right password unlocks it and lock closes it again, with the mount in step", async () => {
    startFake((w) => encryptDrive(w, "d1"));
    expect((await postJson("/api/v1/drives/d1/unlock", { password: PASSWORD })).status).toBe(200);
    const [open] = await (await window.fetch("/api/v1/drives")).json();
    expect(open).toMatchObject({ locked: false, mounted: true, mount_point: "/mnt/d1" });
    expect((await window.fetch("/api/v1/drives/d1/files?path=")).status).toBe(200);
    expect((await (await window.fetch("/api/v1/drives/d1/encryption")).json()).status).toBe("unlocked");
    expect(await (await postJson("/api/v1/drives/d1/unlock", { password: "whatever" })).json()).toMatchObject({ already_unlocked: true });
    expect((await postJson("/api/v1/drives/d1/lock")).status).toBe(200);
    expect((await window.fetch("/api/v1/drives/d1/files?path=")).status).toBe(423);
    const [closed] = await (await window.fetch("/api/v1/drives")).json();
    expect(closed).toMatchObject({ locked: true, mounted: false, mount_point: "" });
  });

  it("an unavailable encrypted drive reports its status and unlocks with the password", async () => {
    startFake((w) => { encryptDrive(w, "d1", { locked: false }); w.drives[0].mountBroken = true; });
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "unavailable", unlocked: false, locked: false });
    expect((await postJson("/api/v1/drives/d1/unlock", { password: PASSWORD })).status).toBe(200);
    expect(await (await window.fetch("/api/v1/drives/d1/encryption")).json()).toMatchObject({ status: "unlocked", unlocked: true });
  });

  it("five wrong passwords lock the person out, even for the right one, per user and drive", async () => {
    const world = startFake((w) => encryptDrive(w, "d1"));
    for (let i = 1; i <= 5; i += 1) {
      const res = await postJson("/api/v1/drives/d1/unlock", { password: "nope" });
      expect(res.status).toBe(401);
      expect((await res.json()).locked_out).toBe(i === 5);
    }
    const res = await postJson("/api/v1/drives/d1/unlock", { password: PASSWORD });
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("too_many_tries");
    // Another person's tries are separate.
    world.users.push(makeUser({ id: "u2", username: "sam", display_name: "Sam", role: "user" }));
    world.access.push({ id: "g1", user_id: "u2", kind: "path", drive_id: "d1", path: "", caps: "view" });
    world.sessionUserId = "u2";
    expect((await postJson("/api/v1/drives/d1/unlock", { password: PASSWORD })).status).toBe(200);
  });

  it("a busy drive refuses to lock", async () => {
    startFake((w) => { encryptDrive(w, "d1", { locked: false }); w.drives[0].lockBusy = true; });
    const res = await postJson("/api/v1/drives/d1/lock");
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("drive_busy");
  });

  it("changing the password needs the current one and a nonempty new one", async () => {
    startFake((w) => encryptDrive(w, "d1"));
    expect((await postJson("/api/v1/drives/d1/password", { current_password: "wrong", new_password: "brand-new-pass-2" })).status).toBe(401);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: PASSWORD, new_password: "" })).status).toBe(400);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: PASSWORD, new_password: "short" })).status).toBe(200);
    expect((await postJson("/api/v1/drives/d1/password", { current_password: "short", new_password: "brand-new-pass-2" })).status).toBe(200);
    expect((await postJson("/api/v1/drives/d1/unlock", { password: "brand-new-pass-2" })).status).toBe(200);
  });

  it("an encrypted drive that isn't registered yet is added with its password", async () => {
    const world = startFake((w) => { w.detected = [{ name: "sdq", encrypted: true, fs_type: "crypto_LUKS", volume_label: "Family" }]; });
    expect((await postJson("/api/v1/drives/sdq/unlock-and-add", { password: "nope" })).status).toBe(401);
    const res = await postJson("/api/v1/drives/sdq/unlock-and-add", { password: PASSWORD });
    expect(res.status).toBe(200);
    const added = world.drives.find((d) => d.label === "Family");
    expect(added).toMatchObject({ encrypted: true, locked: false, mount_point: "/mnt/d2" });
    expect(world.detected).toHaveLength(0);
  });

  it("unlock-and-add refuses a known drive on the same device and re-adds a moved one in place", async () => {
    const world = startFake((w) => {
      encryptDrive(w, "d1");
      w.detected = [
        { name: "sdd1", encrypted: true, volume_label: "Other", drive_id: "d1" },
        { name: "sdd2", encrypted: true, volume_label: "Family vault", drive_id: "d1" },
      ];
    });
    const sameDevice = await postJson("/api/v1/drives/sdd1/unlock-and-add", { password: PASSWORD });
    expect(sameDevice.status).toBe(409);
    expect((await sameDevice.json()).error).toContain("Luna already knows this drive.");
    const moved = await postJson("/api/v1/drives/sdd2/unlock-and-add", { password: PASSWORD });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ ok: true, drive_id: "d1" });
    expect(world.drives.filter((d) => d.id === "d1")).toHaveLength(1);
    expect(world.drives[0]).toMatchObject({ label: "Family photos", device: "sdd2", encrypted: true, locked: false });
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

  it("an encrypted detected drive inspects as locked, not as needing setup", async () => {
    startFake((w) => { w.detected = [{ name: "sdq", encrypted: true, fs_type: "crypto_LUKS", volume_label: "Family vault" }]; });
    const inspect = await postJson("/api/v1/drives/sdq/inspect");
    expect(await inspect.json()).toMatchObject({ encrypted: true, needs_setup: false, readable: false, can_protect: true, entries: [] });
    const peek = await (await window.fetch("/api/v1/drives/sdq/peek")).json();
    expect(peek).toMatchObject({ encrypted: true, needs_setup: false, readable: false, sample: [] });
    const adopt = await postJson("/api/v1/drives/sdq/adopt", { label: "Family" });
    expect(adopt.status).toBe(400);
    expect((await adopt.json()).error).toContain("Enter its password to add it.");
  });

  it("backup folder routes answer 423 when the backup drive is locked", async () => {
    startFake((w) => { encryptDrive(w, "d1"); });
    const list = await window.fetch("/api/v1/drives/d1/backups");
    expect(list.status).toBe(423);
    expect((await list.json()).error).toBe("Unlock that drive to see its backups.");
  });
});
