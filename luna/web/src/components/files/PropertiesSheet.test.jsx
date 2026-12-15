import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";
import Toaster from "@libreloom/ui/components/common/Toaster.jsx";
import PropertiesSheet from "./PropertiesSheet.jsx";

function renderSheet(stat) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(stat), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ToastProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <PropertiesSheet driveId="d1" driveLabel="Photos" path="Taxes" onClose={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    </ToastProvider>,
  );
}

describe("PropertiesSheet private", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("says an item is private", async () => {
    renderSheet({ name: "Taxes", kind: "file", size: 10, modified: 1, private: true, writable: true });
    expect(await screen.findByText("Private")).toBeInTheDocument();
    expect(screen.getByLabelText("Private")).toBeInTheDocument();
  });

  it("does not mention private for an ordinary item", async () => {
    renderSheet({ name: "Taxes", kind: "file", size: 10, modified: 1, private: false, writable: true });
    expect(await screen.findByText("View and change")).toBeInTheDocument();
    expect(screen.queryByLabelText("Private")).toBeNull();
  });
});

describe("PropertiesSheet folder exclusions", () => {
  afterEach(() => vi.unstubAllGlobals());

  function renderFolder(stat, exclusions = {}) {
    const state = {
      photos_excluded: false,
      photos_inherited: false,
      all_excluded: false,
      all_inherited: false,
      ...exclusions,
    };
    const calls = [];
    const json = (body) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
      const u = String(url);
      const method = init.method || "GET";
      calls.push({ url: u, method, body: init.body });
      if (!u.includes("photos-excluded")) return json(stat);
      if (method === "PUT") {
        const body = JSON.parse(String(init.body || "{}"));
        if (body.scope === "all") state.all_excluded = Boolean(body.excluded);
        else state.photos_excluded = Boolean(body.excluded);
        return json({
          ok: true,
          excluded: Boolean(body.excluded),
          photos_excluded: state.photos_excluded,
          photos_inherited: state.photos_inherited,
          all_excluded: state.all_excluded,
          all_inherited: state.all_inherited,
        });
      }
      const out = state.photos_excluded || state.all_excluded;
      return json({
        excluded: out,
        inherited: state.photos_inherited && !out,
        photos_excluded: state.photos_excluded,
        photos_inherited: state.photos_inherited,
        all_excluded: state.all_excluded,
        all_inherited: state.all_inherited,
      });
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <ToastProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <PropertiesSheet driveId="d1" driveLabel="Drive" path="Trips" onClose={() => {}} />
          </MemoryRouter>
        </QueryClientProvider>
        <Toaster />
      </ToastProvider>,
    );
    return { calls };
  }

  const dirStat = { name: "Trips", kind: "dir", size: 0, modified: 1, writable: true };

  it("offers to exclude a folder from Photos", async () => {
    renderFolder(dirStat, { photos_excluded: true });
    const photos = await screen.findByRole("switch", { name: "Exclude contents from Photos" });
    expect(photos).toBeChecked();
    const search = screen.getByRole("switch", { name: "Exclude contents from Search and Photos" });
    expect(search).not.toBeChecked();
  });

  it("can exclude a folder from Search and Photos", async () => {
    const { calls } = renderFolder(dirStat);
    const search = await screen.findByRole("switch", { name: "Exclude contents from Search and Photos" });
    expect(search).not.toBeChecked();
    fireEvent.click(search);
    await waitFor(() => expect(search).toBeChecked());
    const put = calls.find((c) => c.method === "PUT");
    expect(JSON.parse(put.body)).toEqual({ path: "Trips", excluded: true, scope: "all" });
    expect(await screen.findByText("Excluded from Search and Photos")).toBeInTheDocument();
  });

  it("shows Photos as excluded and disabled when Search excludes it too", async () => {
    renderFolder(dirStat, { all_excluded: true });
    const photos = await screen.findByRole("switch", { name: "Exclude contents from Photos" });
    expect(photos).toBeChecked();
    expect(photos).toBeDisabled();
    expect(screen.getByText("Also excluded from Search and Photos.")).toBeInTheDocument();
    const search = screen.getByRole("switch", { name: "Exclude contents from Search and Photos" });
    expect(search).toBeChecked();
    expect(search).not.toBeDisabled();
  });

  it("shows both switches as excluded and disabled when a folder above excludes them", async () => {
    renderFolder(dirStat, { photos_inherited: true, all_inherited: true });
    const photos = await screen.findByRole("switch", { name: "Exclude contents from Photos" });
    const search = screen.getByRole("switch", { name: "Exclude contents from Search and Photos" });
    expect(photos).toBeChecked();
    expect(photos).toBeDisabled();
    expect(search).toBeChecked();
    expect(search).toBeDisabled();
    expect(screen.getAllByText("A folder above is excluded from Search and Photos.")).toHaveLength(2);
  });

  it("keeps Search available when only Photos is excluded above", async () => {
    renderFolder(dirStat, { photos_inherited: true });
    const photos = await screen.findByRole("switch", { name: "Exclude contents from Photos" });
    expect(photos).toBeChecked();
    expect(photos).toBeDisabled();
    const search = screen.getByRole("switch", { name: "Exclude contents from Search and Photos" });
    expect(search).not.toBeChecked();
    expect(search).not.toBeDisabled();
    expect(screen.getByText("A folder above is already excluded.")).toBeInTheDocument();
  });

  it("does not offer them for a file or a folder that can't be changed", async () => {
    renderFolder({ name: "Trips", kind: "dir", size: 0, modified: 1, writable: false });
    expect(await screen.findByText("View only")).toBeInTheDocument();
    expect(screen.queryByText("Exclude contents from Photos")).toBeNull();
    expect(screen.queryByText("Exclude contents from Search and Photos")).toBeNull();
  });
});
