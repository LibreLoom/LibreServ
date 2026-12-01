import { afterEach, describe, expect, it } from "vitest";
import "./index.js";
import { installFake } from "../engine.js";
import { createWorld } from "../world.js";

const originalFetch = window.fetch;
const originalXhr = window.XMLHttpRequest;
const originalWebSocket = window.WebSocket;
const fakeWindow = /** @type {Window & { __lunaFake?: unknown }} */ (window);
const originalFake = fakeWindow.__lunaFake;

const FORM = { drive_id: "d1", path: "Documents/form.lform" };
const ANSWERS = [
  { id: "r1", at: 1727000000, answers: { q_a: "cat", q_b: "small" } },
  { id: "r2", at: 1727000100, answers: { q_a: "cat", q_b: "large" } },
  { id: "r3", at: 1727000200, answers: { q_a: "bird", q_b: "large" } },
];

function startFake() {
  const world = createWorld();
  world.forms = { [`${FORM.drive_id}\0${FORM.path}`]: ANSWERS.map((r) => ({ ...r })) };
  installFake({ world, scenario: {}, now: 0 });
  return world;
}

afterEach(() => {
  window.fetch = originalFetch;
  window.XMLHttpRequest = originalXhr;
  window.WebSocket = originalWebSocket;
  if (originalFake === undefined) delete fakeWindow.__lunaFake;
  else fakeWindow.__lunaFake = originalFake;
});

describe("fake forms routes", () => {
  it("applies every repeated filter key, not just the last one", async () => {
    startFake();
    const params = new URLSearchParams(FORM);
    params.append("filter", "q_a:equals:cat");
    params.append("filter", "q_b:equals:large");
    const res = await window.fetch(`/api/v1/forms/responses?${params}`);
    const page = await res.json();
    expect(page.responses.map((r) => r.id)).toEqual(["r2"]);
  });

  it("passes the same repeated filters to the export", async () => {
    startFake();
    const params = new URLSearchParams(FORM);
    params.append("filter", "q_a:equals:cat");
    params.append("filter", "q_b:equals:large");
    const csv = await (await window.fetch(`/api/v1/forms/export?${params}`)).text();
    expect(csv).toContain("r2");
    expect(csv).not.toContain("r1");
    expect(csv).not.toContain("r3");
  });

  it("serves an xlsx download with the spreadsheet type", async () => {
    startFake();
    const params = new URLSearchParams({ ...FORM, format: "xlsx" });
    const res = await window.fetch(`/api/v1/forms/export?${params}`);
    expect(res.headers.get("content-type")).toContain("spreadsheetml.sheet");
  });

  it("deletes several answers at once and skips a stale id", async () => {
    const world = startFake();
    const res = await window.fetch("/api/v1/forms/responses/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...FORM, ids: ["r1", "r3", "gone"] }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).deleted).toBe(2);
    expect(world.forms[`${FORM.drive_id}\0${FORM.path}`].map((r) => r.id)).toEqual(["r2"]);
  });
});
