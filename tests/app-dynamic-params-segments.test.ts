/**
 * `dynamicParams = false` per segment, as Next.js's build reads it from each
 * loader tree node's module and fails a generated row that leaves out the
 * segment's param.
 *
 * Ported from Next.js: packages/next/src/build/static-paths/app.ts:1087-1107
 * and packages/next/src/build/segment-config/app/app-segments.ts
 * (collectAppPageSegments, collectAppRouteSegments).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { appRouter } from "../packages/vinext/src/routing/app-router.js";
import {
  collectAppPageDynamicParamsFalseSegments,
  createDynamicParamsFalseMissingParamError,
} from "../packages/vinext/src/build/app-page-static-eligibility.js";

const layout =
  "export default function Layout({ children }: { children: React.ReactNode }) { return children; }\n";
const page = "export default function Page() { return null; }\n";
const dynamicParamsFalse = "export const dynamicParams = false;\n";

async function segmentsOf(files: Record<string, string>, pattern: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dynamic-params-segments-"));
  try {
    for (const [file, code] of Object.entries(files)) {
      const filePath = path.join(root, "app", file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, code);
    }
    const route = (await appRouter(path.join(root, "app"), ["tsx", "ts"])).find(
      (candidate) => candidate.pattern === pattern,
    );
    if (!route) throw new Error(`no route ${pattern}`);
    return collectAppPageDynamicParamsFalseSegments(route, null).map((segment) => ({
      ...segment,
      filePath: path.relative(root, segment.filePath).split(path.sep).join("/"),
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("collectAppPageDynamicParamsFalseSegments", () => {
  it("gives a layout in a dynamic segment's directory that segment's param", async () => {
    expect(
      await segmentsOf(
        {
          "layout.tsx": layout,
          "[lang]/layout.tsx": dynamicParamsFalse + layout,
          "[lang]/[slug]/page.tsx": page,
        },
        "/:lang/:slug",
      ),
    ).toEqual([{ filePath: "app/[lang]/layout.tsx", paramName: "lang" }]);
  });

  it("leaves out a page, whose `__PAGE__` segment has no param", async () => {
    expect(
      await segmentsOf(
        { "layout.tsx": layout, "[slug]/page.tsx": dynamicParamsFalse + page },
        "/:slug",
      ),
    ).toEqual([]);
  });

  it("leaves out the root layout and a layout in a static or group directory", async () => {
    expect(
      await segmentsOf(
        {
          "layout.tsx": dynamicParamsFalse + layout,
          "(group)/layout.tsx": dynamicParamsFalse + layout,
          "(group)/docs/layout.tsx": dynamicParamsFalse + layout,
          "(group)/docs/[slug]/page.tsx": page,
        },
        "/docs/:slug",
      ),
    ).toEqual([]);
  });

  it("leaves out a client layout, which has no segment config", async () => {
    expect(
      await segmentsOf(
        {
          "layout.tsx": layout,
          "[slug]/layout.tsx": `"use client";\n${dynamicParamsFalse}${layout}`,
          "[slug]/page.tsx": page,
        },
        "/:slug",
      ),
    ).toEqual([]);
  });

  it("reads only a literal `false`", async () => {
    expect(
      await segmentsOf(
        {
          "layout.tsx": layout,
          "[slug]/layout.tsx": "export const dynamicParams = true;\n" + layout,
          "[slug]/page.tsx": page,
        },
        "/:slug",
      ),
    ).toEqual([]);
  });

  it("lists outer segments first", async () => {
    expect(
      await segmentsOf(
        {
          "layout.tsx": layout,
          "[a]/layout.tsx": dynamicParamsFalse + layout,
          "[a]/[b]/layout.tsx": dynamicParamsFalse + layout,
          "[a]/[b]/page.tsx": page,
        },
        "/:a/:b",
      ),
    ).toEqual([
      { filePath: "app/[a]/layout.tsx", paramName: "a" },
      { filePath: "app/[a]/[b]/layout.tsx", paramName: "b" },
    ]);
  });

  it("gives a route handler's file the last segment of its pathname", async () => {
    expect(
      await segmentsOf(
        {
          "api/[id]/route.ts": `${dynamicParamsFalse}export function GET() { return new Response(); }\n`,
        },
        "/api/:id",
      ),
    ).toEqual([{ filePath: "app/api/[id]/route.ts", paramName: "id" }]);
  });
});

describe("createDynamicParamsFalseMissingParamError", () => {
  const projectDir = path.join(os.tmpdir(), "project");
  const segments = [
    { filePath: path.join(projectDir, "app/[lang]/layout.tsx"), paramName: "lang" },
  ];

  it("fails a row without the segment's param with Next.js's message", () => {
    expect(
      createDynamicParamsFalseMissingParamError(
        segments,
        [{ lang: "en", slug: "a" }, { slug: "b" }],
        projectDir,
      )?.message,
    ).toBe(
      'Segment "app/[lang]/layout.tsx" exports "dynamicParams: false" but the param "lang" is missing from the generated route params.',
    );
  });

  it("accepts rows that all have the param, even an undefined one", () => {
    expect(
      createDynamicParamsFalseMissingParamError(
        segments,
        [{ lang: "en" }, { lang: undefined }],
        projectDir,
      ),
    ).toBeNull();
  });

  it("accepts no rows", () => {
    expect(createDynamicParamsFalseMissingParamError(segments, [], projectDir)).toBeNull();
  });
});
