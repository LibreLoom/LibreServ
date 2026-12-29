import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import BackupItem from "./BackupItem.jsx";

const drive = {
  kind: "drive",
  source_name: "Photos",
  source_path: "photos",
  destination: "Backup drive",
  status: "active",
  state: "ok",
  last_ok_at: Date.now() / 1000 - 300,
  private: true,
};

describe("BackupItem", () => {
  it.each(["primary", "secondary"])("shows name, status, place and last copy on a %s surface", (surface) => {
    render(
      <div className={surface === "primary" ? "surface-secondary" : "surface-primary"}>
        <BackupItem backup={drive} surface={/** @type {any} */ (surface)} note={<p>A note</p>} />
      </div>,
    );
    expect(screen.getByText("Photos")).toBeInTheDocument();
    expect(screen.getByText("Folder backup")).toBeInTheDocument();
    expect(screen.getByText("Backup successful")).toBeInTheDocument();
    expect(screen.getByText("Backup drive")).toBeInTheDocument();
    expect(screen.getByText("Private")).toBeInTheDocument();
    expect(screen.getByText("Last backed up 5 min ago.")).toBeInTheDocument();
    expect(screen.getByText("A note")).toBeInTheDocument();
  });
});

describe("BackupItem disconnected", () => {
  it("shows a backup waiting on a disconnected drive with its reason and no lock claim", () => {
    render(
      <div className="surface-secondary">
        <BackupItem
          backup={{
            id: "b1",
            kind: "drive",
            source_name: "Photos",
            destination: "Backup",
            status: "active",
            state: "waiting",
            paused: null,
            locked_drive_names: [],
            waiting_reason: "Backup isn't connected.",
            last_ok_at: 0,
          }}
        />
      </div>,
    );
    expect(screen.getByText("Waiting")).toBeInTheDocument();
    expect(screen.getByText("Backup isn't connected.")).toBeInTheDocument();
    expect(screen.queryByText(/locked|unlocked/i)).not.toBeInTheDocument();
  });
});

describe("BackupItem paused", () => {
  it.each(["primary", "secondary"])("shows Paused with why on a %s surface", (surface) => {
    render(
      <div className={surface === "primary" ? "surface-secondary" : "surface-primary"}>
        <BackupItem backup={{ ...drive, status: "paused" }} surface={/** @type {any} */ (surface)} />
      </div>,
    );
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Why this backup is paused" })).toBeInTheDocument();
  });
});
