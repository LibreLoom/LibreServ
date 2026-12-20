import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Card from "@libreloom/ui/components/cards/Card.jsx";
import ScheduleStep from "./ScheduleStep.jsx";

const mocks = vi.hoisted(() => ({ syncNow: vi.fn() }));

vi.mock("../api.js", () => ({ syncNow: mocks.syncNow }));

const file = { driveId: "d1", path: "Fastmail.lunamailbak" };

function Harness({ initial, onChange, ctx }) {
  const [value, setValue] = useState(initial);
  return (
    <Card>
      <ScheduleStep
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
        initial={{ schedule: "1h", paused: false, ...overrides.value }}
        onChange={onChange}
        ctx={{ file, canWrite: true, mode: "wizard", onValid, ...overrides.ctx }}
      />
    </QueryClientProvider>,
  );
  return { onChange, onValid };
}

beforeEach(() => {
  mocks.syncNow.mockReset();
});

describe("ScheduleStep", () => {
  it("picks how often Luna checks", async () => {
    const { onChange, onValid } = renderStep();

    expect(screen.getByText(/The first backup of a large mailbox can take hours\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "1 day" }));

    expect(onChange).toHaveBeenCalledWith({ schedule: "1d" });
    await waitFor(() => expect(onValid).toHaveBeenCalledWith(true));
  });

  it("pauses and syncs from Settings", async () => {
    mocks.syncNow.mockResolvedValue({ ok: true });
    const { onChange } = renderStep({
      value: { schedule: "6h" },
      ctx: { mode: "settings" },
    });

    fireEvent.click(screen.getByRole("switch", { name: "Pause syncing" }));
    expect(onChange).toHaveBeenCalledWith({ paused: true });

    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(mocks.syncNow).toHaveBeenCalledWith(file));
  });

  it("disables Sync until the backup signs in again", () => {
    renderStep({ ctx: { mode: "settings", needsSignIn: true } });
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
  });

  it("hides the sync button from people with Read", () => {
    renderStep({ ctx: { mode: "settings", canWrite: false } });
    expect(screen.queryByRole("button", { name: "Sync" })).toBeNull();
  });
});
