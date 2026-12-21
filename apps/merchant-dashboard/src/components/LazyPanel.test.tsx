import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LazyPanel, PanelLoading } from "./LazyPanel";

(globalThis as { React?: typeof React }).React = React;

describe("dashboard panel wrappers", () => {
  it("renders the loading placeholder with an accessible status", () => {
    const html = renderToStaticMarkup(<PanelLoading label="Refunds" />);
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading refunds…");
  });

  it("renders active panels and hides inactive ones", () => {
    expect(renderToStaticMarkup(<LazyPanel><p>Panel content</p></LazyPanel>)).toContain(
      "Panel content",
    );
    const hidden = renderToStaticMarkup(
      <LazyPanel active={false}>
        <p>Panel content</p>
      </LazyPanel>,
    );
    expect(hidden).toContain("hidden");
    expect(hidden).toContain("Panel content");
  });
});
