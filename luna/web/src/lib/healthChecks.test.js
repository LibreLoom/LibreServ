import { describe, expect, it } from "vitest";
import { displayLabel, labelFor, statusRank } from "./healthChecks.js";

describe("healthChecks", () => {
  it("labels core checks in plain language", () => {
    expect(labelFor("disk_space")).toBe("Luna's own storage");
    expect(labelFor("data_path_writable")).toBe("Luna data folder");
    expect(labelFor("database")).toBe("Accounts and settings");
    expect(labelFor("office_pack")).toBe("Documents, spreadsheets, and presentations");
    expect(labelFor("os_update_record")).toBe("Installed system version");
    expect(labelFor("people_photos")).toBe("People in photos");
  });

  it("ranks failures before warnings before passes", () => {
    expect(statusRank("failed")).toBeLessThan(statusRank("warning"));
    expect(statusRank("warning")).toBeLessThan(statusRank("passed"));
  });

  it("uses drive labels from check details", () => {
    expect(
      displayLabel("drive_d1_smart", {
        details: { drive_label: "Family photos" },
      }),
    ).toBe("Family photos: hard drive wear");
  });

  it("names backup rows by what they copy", () => {
    expect(labelFor("offsite_backup_c1")).toBe("Offsite backup");
    expect(
      displayLabel("offsite_backup_c1", { details: { folder: "Photos" } }),
    ).toBe("Photos: offsite backup");
    expect(labelFor("protect_3f6a")).toBe("Protected folder");
    expect(
      displayLabel("protect_3f6a", {
        details: { folder: "Photos", target_drive: "Backup B" },
      }),
    ).toBe("Photos: copy on Backup B");
  });
});
