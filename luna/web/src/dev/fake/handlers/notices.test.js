import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { DEFAULT_NOW, createWorld, notice, user as makeUser } from "../world.js";

const originalDate = window.Date;
const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: any }} */ (window);
const originalFake = fakeWindow.__lunaFake;

/** @param {(world: any) => void} [seed] */
function startFake(seed) {
  const world = createWorld(seed);
  // Seeded notices expire relative to the scenario date, so run on that clock.
  installFake({ world, scenario: {}, now: DEFAULT_NOW });
  return world;
}

const getJson = async (path) => (await window.fetch(path)).json();
const dismiss = (id) =>
  window.fetch(`/api/v1/me/notices/${id}/dismiss`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });

afterEach(() => {
  window.Date = originalDate;
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake GET /api/v1/me/notices", () => {
  it("delivers to an Admin with the drive's current name and the event", async () => {
    startFake((w) => {
      w.notices = [notice({ id: "n1", drive_id: "d1", data: { outcome: "checked" } })];
    });
    expect(await getJson("/api/v1/me/notices")).toStrictEqual([
      {
        id: "n1",
        kind: "drive_repair",
        drive_id: "d1",
        drive_label: "Family photos",
        data: { outcome: "checked" },
        created_at: expect.any(Number),
      },
    ]);
  });

  it("reaches a Member with a folder on the drive and nobody else", async () => {
    const world = startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam" }));
      w.users.push(makeUser({ id: "u3", username: "alex" }));
      w.access = [{ id: "a1", user_id: "u2", drive_id: "d1", path: "Photos", caps: "view" }];
      w.notices = [notice({ id: "n1" })];
    });

    world.sessionUserId = "u2";
    expect(await getJson("/api/v1/me/notices")).toHaveLength(1);

    world.sessionUserId = "u3";
    expect(await getJson("/api/v1/me/notices")).toStrictEqual([]);
  });

  it("reaches a Member who only has an album on the drive", async () => {
    const world = startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam" }));
      w.sharing = {
        subjects: [
          {
            kind: "album",
            drive_id: "d1",
            album_id: "al1",
            members: [{ user_id: "u2", caps: "view" }],
          },
        ],
      };
      w.notices = [notice({ id: "n1" })];
    });

    world.sessionUserId = "u2";
    expect(await getJson("/api/v1/me/notices")).toHaveLength(1);
  });

  it("leaves out notices past their expiry", async () => {
    startFake((w) => {
      w.notices = [notice({ id: "old", expires_at: 1 })];
    });
    expect(await getJson("/api/v1/me/notices")).toStrictEqual([]);
  });
});

describe("fake POST /api/v1/me/notices/:id/dismiss", () => {
  it("hides the notice for one person and keeps it for everyone else", async () => {
    const world = startFake((w) => {
      w.users.push(makeUser({ id: "u2", username: "sam" }));
      w.access = [{ id: "a1", user_id: "u2", drive_id: "d1", path: "Photos", caps: "view" }];
      w.notices = [notice({ id: "n1" })];
    });

    expect((await dismiss("n1")).status).toBe(200);
    expect(await getJson("/api/v1/me/notices")).toStrictEqual([]);

    world.sessionUserId = "u2";
    expect(await getJson("/api/v1/me/notices")).toHaveLength(1);
  });

  it("is idempotent for the same person", async () => {
    startFake((w) => {
      w.notices = [notice({ id: "n1" })];
    });
    expect((await dismiss("n1")).status).toBe(200);
    expect((await dismiss("n1")).status).toBe(200);
  });

  it("answers 404 for a notice Luna does not know", async () => {
    startFake();
    expect((await dismiss("nope")).status).toBe(404);
  });

  it("refuses someone with no access to the drive", async () => {
    const world = startFake((w) => {
      w.users.push(makeUser({ id: "u3", username: "alex" }));
      w.notices = [notice({ id: "n1" })];
    });
    world.sessionUserId = "u3";
    expect((await dismiss("n1")).status).toBe(403);
  });
});
