import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
  CompatibilityLineChart,
  type TrendPoint,
} from "../apps/web/app/compatibility/compatibility-line-chart";

function point(createdAt: number, supportedPassed: number, supportedFailed: number): TrendPoint {
  const counts = { total: 10, passed: 10, failed: 0, skipped: 0, supportedPassed, supportedFailed };
  return {
    createdAt,
    reconstructed: false,
    byRouter: { all: counts, app: counts, pages: counts, both: counts, unknown: counts },
  };
}

describe("compatibility trend chart", () => {
  it("plots 50% at the baseline and keeps lower rates inside the chart", () => {
    const markup = renderToStaticMarkup(
      createElement(CompatibilityLineChart, {
        series: [{ nextRef: "v16.2.6", points: [point(Date.UTC(2026, 0, 1), 4, 6)] }],
        selected: "v16.2.6",
      }),
    );

    expect(markup).toContain(">50%</text>");
    expect(markup).toContain(">100%</text>");
    expect(markup).not.toContain(">0%</text>");
    expect(markup).toContain('d="M 412 16"');
    expect(markup).toContain('d="M 412 252"');
  });

  it("draws every version on one time axis and fades the unselected ones", () => {
    const markup = renderToStaticMarkup(
      createElement(CompatibilityLineChart, {
        series: [
          {
            nextRef: "v16.2.6",
            points: [point(Date.UTC(2026, 0, 1), 10, 0), point(Date.UTC(2026, 0, 3), 10, 0)],
          },
          {
            nextRef: "v16.4.6",
            points: [point(Date.UTC(2026, 0, 2), 10, 0), point(Date.UTC(2026, 0, 3), 10, 0)],
          },
        ],
        selected: "v16.4.6",
      }),
    );

    // v16.2.6 spans the whole axis; v16.4.6 starts halfway along it.
    expect(markup).toContain('d="M 40 16 L 784 16"');
    expect(markup).toContain('d="M 412 16 L 784 16"');
    // The unselected version is faded and drawn first, under the selected one.
    expect(markup).toMatch(/<g stroke-opacity="0.25"><path d="M 40 16 L 784 16"/);
    expect(markup).toMatch(/<g stroke-opacity="1"><path d="M 412 16 L 784 16"/);
    // Only the selected version gets hoverable points.
    expect(markup.match(/<circle [^>]*r="4"/g)).toHaveLength(2);
    expect(markup).toContain("Next.js v16.2.6 (faded)");
  });

  it("marks an unselected version with a single run with faded dots", () => {
    const markup = renderToStaticMarkup(
      createElement(CompatibilityLineChart, {
        series: [
          {
            nextRef: "v16.2.6",
            points: [point(Date.UTC(2026, 0, 1), 10, 0), point(Date.UTC(2026, 0, 3), 10, 0)],
          },
          { nextRef: "v16.4.6", points: [point(Date.UTC(2026, 0, 3), 10, 0)] },
        ],
        selected: "v16.2.6",
      }),
    );

    expect(markup.match(/<circle [^>]*r="3"[^>]*fill-opacity="0.25"/g)).toHaveLength(2);
  });
});
