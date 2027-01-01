import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld } from "../world.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

function startFake(seed) {
  const world = createWorld(seed);
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

const jsonRequest = (method, path, body = {}) =>
  window.fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake People in Photos endpoints", () => {
  it("lists people, toggles settings, and deletes all face data", async () => {
    startFake((w) => {
      w.photoPeople = {
        enabled: true,
        memory_ok: true,
        scanning: false,
        left: 0,
        has_data: true,
        pending_drives: ["Backup B"],
        paused: null,
        people: [{ id: "p:1", kind: "person", name: "Emma", count: 2, can_edit: true }],
        hidden_people: [],
        faces: {},
        suggestions: {},
        person_faces: {},
      };
    });
    const list = await (await window.fetch("/api/v1/photos/people")).json();
    expect(list.people).toHaveLength(1);
    expect(list.enabled).toBe(true);

    const off = await jsonRequest("PUT", "/api/v1/photos/people/settings", { enabled: false });
    expect(await off.json()).toEqual({ ok: true, enabled: false });
    const settings = await (await window.fetch("/api/v1/photos/people/settings")).json();
    expect(settings).toMatchObject({ enabled: false, has_data: true, pending_drives: ["Backup B"] });
    expect(settings.scan.paused).toBe("People are off");

    const removed = await (await window.fetch("/api/v1/photos/people", { method: "DELETE" })).json();
    expect(removed).toEqual({ pending_drives: ["Backup B"] });
  });

  it("renames, hides, merges, splits, and removes individual faces", async () => {
    const world = startFake((w) => {
      w.photoPeople = {
        enabled: true,
        memory_ok: true,
        scanning: false,
        left: 0,
        has_data: true,
        pending_drives: [],
        paused: null,
        people: [
          { id: "p:1", kind: "person", name: "Emma", count: 2, can_edit: true },
          { id: "g:d1:g1", kind: "group", name: null, count: 3, can_edit: true },
        ],
        hidden_people: [{ id: "p:2", kind: "person", name: "Ana", count: 1, hidden: true, can_edit: true }],
        faces: {
          "d1\0a.jpg": [{ id: "face-1", box: { x1: 0.1, y1: 0.1, x2: 0.3, y2: 0.3 } }],
        },
        suggestions: { "p:1": [{ id: "p:2", name: "Ana", count: 1 }] },
        person_faces: {
          "p:1": [
            { id: "face-1", cover: { thumb: "/a" } },
            { id: "face-2", cover: { thumb: "/b" } },
          ],
        },
      };
    });

    await jsonRequest("PUT", "/api/v1/photos/people/g:d1:g1/name", { name: "Liam" });
    expect(world.photoPeople.people[1]).toMatchObject({ name: "Liam", kind: "person" });

    const suggestions = await (await window.fetch("/api/v1/photos/people/p:1/suggestions")).json();
    expect(suggestions.suggestions[0].name).toBe("Ana");

    const faces = await (await window.fetch("/api/v1/photos/faces?drive_id=d1&path=a.jpg")).json();
    expect(faces.faces[0].id).toBe("face-1");

    await jsonRequest("PUT", "/api/v1/photos/people/p:1/hidden", { hidden: true });
    const hiddenList = await (await window.fetch("/api/v1/photos/people?all=1&hidden=1")).json();
    expect(hiddenList.hidden_people.some((e) => e.id === "p:1")).toBe(true);
    await jsonRequest("PUT", "/api/v1/photos/people/p:1/hidden", { hidden: false });

    const personFaces = await (await window.fetch("/api/v1/photos/people/p:1/faces")).json();
    expect(personFaces.faces).toHaveLength(2);

    await jsonRequest("POST", "/api/v1/photos/people/p:1/split", { faces: ["face-1"] });
    const afterSplit = await (await window.fetch("/api/v1/photos/people/p:1/faces")).json();
    expect(afterSplit.faces.map((f) => f.id)).toEqual(["face-2"]);

    await jsonRequest("POST", "/api/v1/photos/faces/face-1/not-person", { person_id: "p:1" });
    const afterRemove = await (await window.fetch("/api/v1/photos/faces?drive_id=d1&path=a.jpg")).json();
    expect(afterRemove.faces).toEqual([]);

    await jsonRequest("POST", "/api/v1/photos/people/merge", {
      source_id: "p:2",
      target_id: "p:1",
    });
    const merged = await (await window.fetch("/api/v1/photos/people?all=1&hidden=1")).json();
    expect(merged.people.find((e) => e.id === "p:1").count).toBe(2);
    expect(merged.hidden_people.some((e) => e.id === "p:2")).toBe(false);
  });
});
