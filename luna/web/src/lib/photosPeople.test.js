import { describe, expect, it } from "vitest";
import {
  findPersonEntry,
  normalizePeopleData,
  peopleListUrl,
  photosFacesUrl,
} from "./photosPeople.js";

describe("photosPeople", () => {
  it("builds encoded people and face URLs", () => {
    expect(peopleListUrl({ all: true, hidden: true })).toBe(
      "/api/v1/photos/people?all=1&hidden=1",
    );
    expect(photosFacesUrl("d1", "a/b c.jpg")).toBe(
      "/api/v1/photos/faces?drive_id=d1&path=a%2Fb%20c.jpg",
    );
  });

  it("turns missing, malformed, disabled and low-memory answers into an empty list", () => {
    for (const data of [null, undefined, [], {}, { enabled: false }, { enabled: true, memory_ok: false }]) {
      const value = /** @type {any} */ (data);
      const normalized = normalizePeopleData(data);
      expect(normalized.people).toEqual([]);
      expect(normalized.hiddenPeople).toEqual([]);
      expect(normalized.enabled).toBe(Boolean(value?.enabled === true));
    }
  });

  it("keeps valid lists and finds entries", () => {
    const data = {
      enabled: true,
      memory_ok: true,
      scanning: true,
      left: 4,
      people: [{ id: "p:1", name: "Emma" }],
      hidden_people: [{ id: "p:2", name: "Ana" }],
    };
    const normalized = normalizePeopleData(data);
    expect(normalized.scanning).toBe(true);
    expect(normalized.left).toBe(4);
    expect(findPersonEntry(data, "p:1")).toEqual({ id: "p:1", name: "Emma" });
    expect(findPersonEntry(data, "p:2")).toEqual({ id: "p:2", name: "Ana" });
    expect(findPersonEntry(data, "missing")).toBeNull();
    expect(findPersonEntry({ enabled: false, people: [] }, "p:1")).toBeNull();
  });
});
