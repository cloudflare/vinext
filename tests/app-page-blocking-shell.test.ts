/**
 * Which Cache Components pages may render blocking, without a static shell,
 * and the error the build reports for the others.
 *
 * Ported from Next.js: server/app-render/instant-validation/instant-config.tsx
 * (isPageAllowedToBlock :80-110), server/app-render/blocking-route-messages.ts,
 * test/e2e/app-dir/instant-validation-static-shells.
 */
import { describe, it, expect } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Suspense, createElement, use, type ReactNode } from "react";
import { appRouter } from "../packages/vinext/src/routing/app-router.js";
import { isAppPageRouteAllowedToBlock } from "../packages/vinext/src/build/app-page-static-eligibility.js";
import { createDynamicOrRuntimeBodyError } from "../packages/vinext/src/server/app-blocking-route-errors.js";
import { RootLayoutBoundary } from "../packages/vinext/src/server/app-root-layout-boundary.js";
import {
  isSuspenseAboveBodyHole,
  isSuspenseBoundedHole,
} from "../packages/vinext/src/server/app-suspense-above-body.js";
import {
  formatAppPprShellState,
  parseAppPprShellState,
} from "../packages/vinext/src/server/app-ppr-fallback-shell.js";

const layout =
  "export default function Layout({ children }: { children: React.ReactNode }) { return children; }\n";
const page = "export default async function Page() { return null; }\n";

// The ESM lines of an MDX source, as utils/mdx-scan.ts's reader keeps them.
const readMdxEsm = (source: string) =>
  source
    .split("\n")
    .filter((line) => /^(?:import|export)\s/.test(line))
    .join("\n");

async function allowedToBlock(
  files: Record<string, string>,
  pattern: string,
  mdxReader: ((source: string) => string) | null = null,
): Promise<boolean> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-blocking-shell-"));
  try {
    for (const [file, code] of Object.entries(files)) {
      const filePath = path.join(root, "app", file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, code);
    }
    const route = (await appRouter(path.join(root, "app"), ["tsx", "mdx"])).find(
      (candidate) => candidate.pattern === pattern,
    );
    if (!route) throw new Error(`no route ${pattern}`);
    return isAppPageRouteAllowedToBlock(route, mdxReader);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("isAppPageRouteAllowedToBlock", () => {
  it("requires a shell when no segment exports `instant`", async () => {
    expect(
      await allowedToBlock({ "layout.tsx": layout, "blocking/page.tsx": page }, "/blocking"),
    ).toBe(false);
  });

  it("lets the page's `instant = false` allow blocking", async () => {
    expect(
      await allowedToBlock(
        { "layout.tsx": layout, "blocking/page.tsx": `export const instant = false\n${page}` },
        "/blocking",
      ),
    ).toBe(true);
  });

  it("lets a layout's `instant = false` allow blocking below it", async () => {
    expect(
      await allowedToBlock(
        {
          "layout.tsx": layout,
          "blocking/layout.tsx": `export const instant = false\n${layout}`,
          "blocking/page.tsx": page,
        },
        "/blocking",
      ),
    ).toBe(true);
  });

  it("lets the first `instant` from the root decide", async () => {
    expect(
      await allowedToBlock(
        {
          "layout.tsx": `export const instant = true\n${layout}`,
          "blocking/page.tsx": `export const instant = false\n${page}`,
        },
        "/blocking",
      ),
    ).toBe(false);
  });

  it("reads an MDX page's `instant` from its ESM", async () => {
    const files = {
      "layout.tsx": layout,
      "blocking/page.mdx": "export const instant = false\n\n# Blocking\n",
    };
    expect(await allowedToBlock(files, "/blocking", readMdxEsm)).toBe(true);
    // Without the MDX parser, which an MDX page can't build without either.
    expect(await allowedToBlock(files, "/blocking")).toBe(false);
  });

  it("lets a parallel slot's `instant = false` allow blocking", async () => {
    expect(
      await allowedToBlock(
        {
          "layout.tsx": layout,
          "page.tsx": page,
          "@modal/page.tsx": `export const instant = false\n${page}`,
          "@modal/default.tsx": "export default function Default() { return null; }\n",
          "default.tsx": "export default function Default() { return null; }\n",
        },
        "/",
      ),
    ).toBe(true);
  });
});

// Ported from Next.js: dynamic-rendering-validation.ts:88-107, :747-757
// (hasSuspenseAboveBody), with the stacks a real prerender's abort reports.
describe("a Suspense above the body", () => {
  const never = new Promise<never>(() => {});
  function Hole(): ReactNode {
    use(never);
    return null;
  }

  async function holeStacks(root: (hole: ReactNode) => ReactNode): Promise<string[]> {
    const { prerender } = await import("react-dom/static");
    const controller = new AbortController();
    const stacks: string[] = [];
    const pending = prerender(
      createElement(RootLayoutBoundary, null, root(createElement(Hole))),
      {
        signal: controller.signal,
        onError(_error: unknown, errorInfo?: { componentStack?: string | null }) {
          if (typeof errorInfo?.componentStack === "string") stacks.push(errorInfo.componentStack);
        },
      },
    );
    setTimeout(() => controller.abort(), 0);
    await pending;
    return stacks;
  }

  it("is read from a hole below a Suspense around <html>", async () => {
    const stacks = await holeStacks((hole) =>
      createElement(
        Suspense,
        null,
        createElement("html", null, createElement("body", null, hole)),
      ),
    );
    expect(stacks.length).toBeGreaterThan(0);
    expect(stacks.some(isSuspenseAboveBodyHole)).toBe(true);
  });

  it("is read from a hole below a Suspense between <html> and <body>", async () => {
    const stacks = await holeStacks((hole) =>
      createElement(
        "html",
        null,
        createElement(Suspense, null, createElement("body", null, hole)),
      ),
    );
    expect(stacks.some(isSuspenseAboveBodyHole)).toBe(true);
  });

  it("isn't read from a hole below a Suspense inside the body", async () => {
    const stacks = await holeStacks((hole) =>
      createElement(
        "html",
        null,
        createElement("body", null, createElement(Suspense, null, hole)),
      ),
    );
    expect(stacks.length).toBeGreaterThan(0);
    expect(stacks.some(isSuspenseAboveBodyHole)).toBe(false);
  });

  it("travels with the shell's state to the build", () => {
    const base = { prelude: false, postponed: null, resumeDataCache: null, generated: null };
    expect(
      parseAppPprShellState(formatAppPprShellState({ ...base, suspenseAboveBody: true })),
    ).toEqual({ ...base, suspenseAboveBody: true });
    expect(parseAppPprShellState(formatAppPprShellState(base))).toEqual(base);
  });

  // Ported from Next.js: dynamic-rendering-validation.ts:87, :758-762
  // (hasSuspenseRegex), which lets a hole with a fallback pass.
  it("tells a hole with a Suspense fallback from one that blocks the shell", async () => {
    const bounded = await holeStacks((hole) =>
      createElement(
        "html",
        null,
        createElement("body", null, createElement(Suspense, null, hole)),
      ),
    );
    expect(bounded.length).toBeGreaterThan(0);
    expect(bounded.every(isSuspenseBoundedHole)).toBe(true);
    const blocking = await holeStacks((hole) =>
      createElement("html", null, createElement("body", null, hole)),
    );
    expect(blocking.length).toBeGreaterThan(0);
    expect(blocking.some(isSuspenseBoundedHole)).toBe(false);
  });

  it("carries the blocking holes' stacks with the shell's state", () => {
    const base = { prelude: false, postponed: null, resumeDataCache: null, generated: null };
    const stacks = ["\n    at Page (app/page.tsx:6:19)\n    at body (<anonymous>)"];
    expect(
      parseAppPprShellState(formatAppPprShellState({ ...base, blockingHoleStacks: stacks })),
    ).toEqual({ ...base, blockingHoleStacks: stacks });
    // An empty list isn't written.
    expect(
      parseAppPprShellState(formatAppPprShellState({ ...base, blockingHoleStacks: [] })),
    ).toEqual(base);
  });
});

describe("createDynamicOrRuntimeBodyError", () => {
  it("names the route as Next.js does and points at `instant = false`", () => {
    const { message } = createDynamicOrRuntimeBodyError("/blog/[slug]");
    expect(message).toMatch(
      /^Route "\/blog\/\[slug\]": Next\.js encountered uncached or runtime data during prerendering\.\n\n/,
    );
    expect(message).toContain(
      "  - [block] Set `export const instant = false` to allow a blocking route",
    );
    expect(message).toMatch(/Learn more: https:\/\/nextjs\.org\/docs\/messages\/blocking-prerender-dynamic$/);
  });
});
