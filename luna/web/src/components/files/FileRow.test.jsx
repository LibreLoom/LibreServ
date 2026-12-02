import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import FileRow from "./FileRow.jsx";

const api = new Proxy({}, { get: () => vi.fn() });

function apiWith(overrides) {
  return new Proxy(overrides, {
    get: (target, key) => (key in target ? target[key] : vi.fn()),
  });
}

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <div data-testid="location">{pathname + search}</div>;
}

function renderRow(overrides = {}, { withLocation = false } = {}) {
  return render(
    <MemoryRouter>
      <ul>
        <FileRow
          entry={{ name: "a.txt", kind: "file", caps: "" }}
          path=""
          fullPath="a.txt"
          striped={false}
          isSelected={false}
          isDrop={false}
          isPicker={false}
          pickerMode={false}
          pickSelected={false}
          multiSelect={false}
          linkNavigation
          canDragRow={false}
          dropEnabled={false}
          trashView={false}
          dense={false}
          isSmUp
          hasShare={false}
          enableDownload={false}
          renderRowActions={undefined}
          surface="secondary"
          hasCopy
          hasMove
          hasRename
          hasDelete
          api={api}
          folderHref={() => "/"}
          fileHref={() => "/"}
          driveId="d1"
          {...overrides}
        />
      </ul>
      {withLocation ? <LocationProbe /> : null}
    </MemoryRouter>,
  );
}

describe("FileRow", () => {
  it("shows every action inline on wide screens", () => {
    renderRow();
    expect(screen.getByRole("button", { name: "Copy a.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for a.txt" })).not.toBeInTheDocument();
  });

  it("collapses actions into one three-dot button on phones", async () => {
    renderRow({ isSmUp: false });
    expect(screen.queryByRole("button", { name: "Copy a.txt" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Actions for a.txt" }));
    expect(await screen.findByText("Rename")).toBeInTheDocument();
  });

  // The explorer supplies its own action row. On a phone that row used to
  // render in full, squeezing the file name to nothing.
  it("collapses an explorer row's actions into the three-dot button on phones", async () => {
    renderRow({
      isSmUp: false,
      renderRowActions: () => <button type="button">Explorer action</button>,
      renderRowSheetActions: (_ctx, close) => (
        <button type="button" onClick={close}>Sheet action</button>
      ),
    });
    expect(screen.queryByText("Explorer action")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Actions for a.txt" }));
    expect(await screen.findByText("Sheet action")).toBeInTheDocument();
  });

  it("keeps an explorer row's actions inline on wide screens", () => {
    renderRow({ renderRowActions: () => <button type="button">Explorer action</button> });
    expect(screen.getByText("Explorer action")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for a.txt" })).not.toBeInTheDocument();
  });

  it("opens a file when its row is clicked outside the name", async () => {
    const openFile = vi.fn();
    const { container } = renderRow({ api: apiWith({ openFile }) });
    await userEvent.click(container.querySelector('[data-file-path="a.txt"]'));
    expect(openFile).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ fullPath: "a.txt" }));
  });

  it("opens only once when the name itself is clicked", async () => {
    const openFile = vi.fn();
    renderRow({ api: apiWith({ openFile }) });
    await userEvent.click(screen.getByRole("link", { name: "a.txt" }));
    expect(openFile).toHaveBeenCalledOnce();
  });

  it("does not open when a checkbox or row action is clicked", async () => {
    const openFile = vi.fn();
    renderRow({ multiSelect: true, api: apiWith({ openFile }) });
    await userEvent.click(screen.getByLabelText("Select a.txt"));
    await userEvent.click(screen.getByRole("button", { name: "Copy a.txt" }));
    expect(openFile).not.toHaveBeenCalled();
  });

  it("follows a folder row's link when the row is clicked outside the name", async () => {
    const { container } = renderRow(
      {
        entry: { name: "album", kind: "dir", caps: "" },
        fullPath: "album",
        folderHref: () => "/album",
      },
      { withLocation: true },
    );
    await userEvent.click(container.querySelector('[data-file-path="album"]'));
    expect(screen.getByTestId("location")).toHaveTextContent("/album");
  });

  it("does not open when clicking inside a portaled phone action sheet", async () => {
    const openFile = vi.fn();
    renderRow({
      isSmUp: false,
      api: apiWith({ openFile }),
      renderRowSheetActions: () => <div>Sheet body</div>,
    });
    await userEvent.click(screen.getByRole("button", { name: "Actions for a.txt" }));
    await userEvent.click(await screen.findByText("Sheet body"));
    expect(openFile).not.toHaveBeenCalled();
  });
});
