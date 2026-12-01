import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import FoldersStep from "./FoldersStep.jsx";

const mocks = vi.hoisted(() => ({ folders: vi.fn() }));

vi.mock("../api.js", () => ({ folders: mocks.folders }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };
const FOLDERS = [
  { name: "Inbox", role: "inbox", count: 12408 },
  { name: "Sent", role: "sent", count: 5120 },
  { name: "Archive", role: "archive", count: 24011 },
  { name: "Junk", role: "junk", count: 3911 },
];

function Harness({ initial, onChange, ctx }) {
  const [value, setValue] = useState(initial);
  return (
    <Card>
      <FoldersStep
        value={value}
        onChange={(patch) => {
          onChange(patch);
          setValue((current) => ({ ...current, ...patch }));
        }}
        ctx={ctx}
      />
    </Card>
  );
}

function renderStep(overrides = {}) {
  const onChange = vi.fn();
  const onValid = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Harness
        initial={{ folders: [], ...overrides.value }}
        onChange={onChange}
        ctx={{ file, canWrite: true, mode: "wizard", onValid, ...overrides.ctx }}
      />
    </QueryClientProvider>,
  );
  return { onChange, onValid };
}

beforeEach(() => {
  mocks.folders.mockReset();
  mocks.folders.mockResolvedValue([]);
});

describe("FoldersStep", () => {
  it("starts the wizard with Inbox and Sent on", async () => {
    const { onChange } = renderStep({ ctx: { folders: FOLDERS } });

    expect(screen.getByText("Inbox")).toBeTruthy();
    expect(screen.getByText("12,408 messages")).toBeTruthy();
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ folders: ["Inbox", "Sent"] }));
    expect(screen.getByText("You can change this any time in Settings.")).toBeTruthy();
  });

  it("turns a folder off", async () => {
    const { onChange } = renderStep({ ctx: { folders: FOLDERS } });
    await waitFor(() => expect(screen.getByRole("switch", { name: "Sent" })).toBeChecked());

    fireEvent.click(screen.getByRole("switch", { name: "Sent" }));

    expect(onChange).toHaveBeenCalledWith({ folders: ["Inbox"] });
  });

  it("shows the account's folders in Settings and disables them for Read", async () => {
    mocks.folders.mockResolvedValue(FOLDERS);
    renderStep({ value: { folders: ["Inbox"] }, ctx: { mode: "settings", canWrite: false } });

    expect(await screen.findByText("Junk")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Inbox" })).toBeDisabled();
  });
});
