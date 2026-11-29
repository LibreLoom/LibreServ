import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { FileSourceProvider, driveSource } from "../../../lib/fileSource.jsx";
import ModelViewer from "./ModelViewer.jsx";

const ASCII_TRIANGLE = `solid t
facet normal 0 0 1
 outer loop
  vertex 0 0 0
  vertex 1 0 0
  vertex 0 1 0
 endloop
endfacet
endsolid t
`;

function renderViewer(bytes) {
  const source = { ...driveSource, fetchBytes: async () => bytes };
  return render(
    <FileSourceProvider source={source}>
      <ModelViewer driveId="d1" path="part.stl" />
    </FileSourceProvider>,
  );
}

describe("ModelViewer", () => {
  it("says so when the file is not a readable model or the browser has no 3D", async () => {
    // jsdom has no WebGL and this is not an STL: either way the person gets
    // a plain message instead of a blank box.
    renderViewer(new TextEncoder().encode("not a model").buffer);
    expect(await screen.findByText(/couldn't show this 3D model/i)).toBeTruthy();
  });

  it("falls back cleanly when WebGL is unavailable", async () => {
    renderViewer(new TextEncoder().encode(ASCII_TRIANGLE).buffer);
    expect(await screen.findByText(/couldn't show this 3D model/i)).toBeTruthy();
  });
});
