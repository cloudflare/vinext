import { describe, expect, it } from "vite-plus/test";
import { staticExportServerFeaturesWarning } from "../packages/vinext/src/build/lifecycle.js";

// Port of test/e2e/middleware-src/middleware-src.test.ts and
// middleware-src-node "should warn about middleware on export" (Next.js
// 16.4.6): `next build` with `output: "export"` warns that a static export
// disables API routes and middleware (packages/next/src/export/index.ts:646).
const MESSAGE =
  "Statically exporting a Next.js application via `next export` disables API routes and middleware.";

describe("static export server features warning", () => {
  it("warns when a static export has middleware", () => {
    expect(
      staticExportServerFeaturesWarning({
        output: "export",
        hasMiddleware: true,
        prerenderResult: { routes: [{ route: "/", status: "rendered" } as never] },
      }),
    ).toContain(MESSAGE);
  });

  it("warns when a static export has an API route", () => {
    expect(
      staticExportServerFeaturesWarning({
        output: "export",
        hasMiddleware: false,
        prerenderResult: { routes: [{ route: "/api/hello", status: "skipped", reason: "api" }] },
      }),
    ).toContain(MESSAGE);
  });

  it("stays quiet without API routes or middleware, or without output: export", () => {
    expect(
      staticExportServerFeaturesWarning({
        output: "export",
        hasMiddleware: false,
        prerenderResult: { routes: [] },
      }),
    ).toBeNull();
    expect(
      staticExportServerFeaturesWarning({
        output: "",
        hasMiddleware: true,
        prerenderResult: { routes: [{ route: "/api/hello", status: "skipped", reason: "api" }] },
      }),
    ).toBeNull();
  });
});
