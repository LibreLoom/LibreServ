import { describe, expect, it } from "vitest";
import { createElement } from "react";
import SettingsCard from "../components/settings/SettingsCard.jsx";
import SettingsRow from "../components/settings/SettingsRow.jsx";
import {
  buildSettingsIndex,
  extractSettingsItems,
  findSettingsTarget,
  normalize,
  searchSettings,
  stem,
} from "./settingsSearch.js";

function Appearance() {
  return (
    <div>
      <SettingsCard title="Theme" padding={false} keywords={["display", "theme"]}>
        <SettingsRow
          label="Color Scheme"
          description="Choose light, dark, or follow system preference"
          keywords="night colour"
        >
          <span />
        </SettingsRow>
      </SettingsCard>
      <SettingsCard title="Haptics">
        <p>Feel a small buzz on touch screens.</p>
      </SettingsCard>
    </div>
  );
}

function Devices() {
  return (
    <SettingsCard title="Mobile App">
      <p>Back up your photos from your phone.</p>
    </SettingsCard>
  );
}

/** @returns {never} */
function Broken() {
  throw new Error("needs live data");
}

const categories = [
  { id: "appearance", label: "Appearance", Component: Appearance },
  { id: "devices", label: "Devices", Component: Devices },
  { id: "broken", label: "Broken", Component: Broken },
];

describe("settings search", () => {
  it("reads cards and rows from whatever the shared components draw", async () => {
    const errors = [];
    const index = await buildSettingsIndex(categories, (node) => node, {
      onError: (id) => errors.push(id),
    });
    expect(errors).toEqual(["broken"]);
    expect(index.map((h) => `${h.kind}:${h.title}`)).toEqual([
      "category:Appearance",
      "card:Theme",
      "row:Color Scheme",
      "card:Haptics",
      "category:Devices",
      "card:Mobile App",
      "category:Broken",
    ]);
    const row = index.find((h) => h.kind === "row");
    expect(row).toMatchObject({ cardTitle: "Theme", categoryId: "appearance" });
    expect(row?.text).toMatch(/follow system/);
  });

  it("finds hits by name first, then by the small print", async () => {
    const index = await buildSettingsIndex(categories, (node) => node);
    expect(searchSettings(index, "color")[0]).toMatchObject({ title: "Color Scheme" });
    expect(searchSettings(index, "buzz").map((h) => h.title)).toEqual(["Haptics"]);
    expect(searchSettings(index, "photos phone").map((h) => h.title)).toEqual(["Mobile App"]);
    expect(searchSettings(index, "dark theme").map((h) => h.title)).toEqual(["Color Scheme"]);
    expect(searchSettings(index, "nope")).toEqual([]);
    expect(searchSettings(index, "   ")).toEqual([]);
  });

  it("ignores case and accents", () => {
    expect(normalize("  Café  MODE ")).toBe("cafe mode");
  });

  it("reads keywords from cards and rows, and lets rows inherit their card's keywords", async () => {
    const doc = new DOMParser().parseFromString(
      '<div data-settings-item="card" data-settings-keywords="dark night"><h2>Theme</h2><section data-settings-item="row" data-settings-keywords="colour scheme"><span data-settings-label>Color</span><p data-settings-description>Pick a scheme</p></section></div>',
      "text/html",
    );
    expect(extractSettingsItems(doc.body)).toEqual([
      { kind: "card", title: "Theme", cardTitle: "", text: "", keywords: "dark night" },
      {
        kind: "row",
        title: "Color",
        cardTitle: "Theme",
        text: "Pick a scheme",
        keywords: "colour scheme",
        cardKeywords: "dark night",
      },
    ]);
  });

  it("matches everyday aliases on categories, cards, and rows", async () => {
    const index = await buildSettingsIndex(
      [
        {
          id: "appearance",
          label: "Appearance",
          keywords: ["display", "look and feel"],
          Component: Appearance,
        },
        { id: "devices", label: "Devices", Component: Devices },
      ],
      (node) => node,
    );
    expect(searchSettings(index, "night")[0]).toMatchObject({ title: "Color Scheme" });
    expect(searchSettings(index, "colour").map((h) => h.title)).toContain("Color Scheme");
    expect(searchSettings(index, "look").map((h) => h.title)).toContain("Color Scheme");
  });

  it("matches categories first and prefers names and keywords over the small print", async () => {
    function Security() {
      return (
        <div>
          <SettingsCard title="Password" keywords="sign in">
            <p>Change the password here.</p>
          </SettingsCard>
          <SettingsCard title="Other">
            <p>This small print mentions a password once.</p>
          </SettingsCard>
        </div>
      );
    }
    const icon = () => null;
    const index = await buildSettingsIndex(
      [
        {
          id: "security",
          label: "Security",
          keywords: ["password", "login"],
          icon,
          Component: Security,
        },
      ],
      (node) => node,
    );
    const hits = searchSettings(index, "password");
    expect(hits[0]).toMatchObject({ kind: "category", categoryId: "security", categoryIcon: icon });
    expect(hits.findIndex((h) => h.title === "Password")).toBeLessThan(
      hits.findIndex((h) => h.title === "Other"),
    );
    expect(searchSettings(index, "display")).toEqual([]);
  });

  it("matches simple word endings and every word in a multi-word query", async () => {
    function Updates() {
      return (
        <SettingsCard title="System updates">
          <p>Pick a release channel.</p>
        </SettingsCard>
      );
    }
    const index = await buildSettingsIndex(
      [{ id: "about", label: "About", Component: Updates }],
      (node) => node,
    );
    expect(stem("updates")).toBe(stem("update"));
    expect(searchSettings(index, "updating").map((h) => h.title)).toEqual(["System updates"]);
    expect(searchSettings(index, "system updates").map((h) => h.title)).toEqual(["System updates"]);
    expect(searchSettings(index, "system password")).toEqual([]);
  });

  it("finds the same card or row again in the live page", async () => {
    const index = await buildSettingsIndex(categories, (node) => node);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    await act(async () => {
      createRoot(host).render(createElement(Appearance));
    });
    const row = index.find((h) => h.kind === "row");
    const card = index.find((h) => h.title === "Haptics");
    expect(findSettingsTarget(host, row).textContent).toMatch(/Color Scheme/);
    expect(findSettingsTarget(host, card).textContent).toMatch(/buzz/);
    expect(findSettingsTarget(host, { ...card, title: "Missing" })).toBeNull();
    host.remove();
  });

  it("keeps words from neighbouring elements apart", () => {
    const doc = new DOMParser().parseFromString(
      '<div data-settings-item="card"><h2>Connect</h2><div><b>Off</b><span>Public address</span></div></div>',
      "text/html",
    );
    expect(extractSettingsItems(doc.body)[0].text).toBe("Off Public address");
  });

  it("indexes nested row text separately without changing the original card", () => {
    const doc = new DOMParser().parseFromString(
      '<article data-settings-item="card"><h2>Network</h2><p>Ready</p><section data-settings-item="row"><span data-settings-label>Address</span><p data-settings-description>Local address</p></section></article>',
      "text/html",
    );
    const before = doc.body.innerHTML;
    expect(extractSettingsItems(doc.body)).toEqual([
      { kind: "card", title: "Network", cardTitle: "", text: "Ready" },
      { kind: "row", title: "Address", cardTitle: "Network", text: "Local address" },
    ]);
    expect(doc.body.innerHTML).toBe(before);
  });

  it("leaves out cards without a title", () => {
    const doc = new DOMParser().parseFromString(
      '<div data-settings-item="card"><p>no heading</p></div>',
      "text/html",
    );
    expect(extractSettingsItems(doc.body)).toEqual([]);
  });
});
