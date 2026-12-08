import fs from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Route } from "@playwright/test";
import { linkFixtureNodeModules, waitForAppRouterHydration } from "../../helpers";

type ProductionApp = {
  baseUrl: string;
  fixtureRoot: string;
  server: Server;
};

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  server.closeAllConnections();
  await closed;
}

async function writeMiddlewareFixtureFiles(fixtureRoot: string, dynamicDir: string): Promise<void> {
  await fs.writeFile(
    path.join(dynamicDir, "loading.tsx"),
    `export default function Loading() {
  return <div id="dynamic-page-loading-a">Loading a...</div>;
}
`,
  );
  await fs.writeFile(
    path.join(dynamicDir, "page.tsx"),
    `import { connection } from "next/server";

export function generateStaticParams() {
  return [{ param: "a" }, { param: "b" }];
}

export default async function Page({ params }: { params: Promise<{ param: string }> }) {
  await connection();
  const { param } = await params;
  await new Promise((resolve) => setTimeout(resolve, 500));
  return <div id={\`dynamic-page-content-\${param}\`}>{\`Dynamic page \${param}\`}</div>;
}
`,
  );
  await fs.writeFile(
    path.join(fixtureRoot, "middleware.ts"),
    `import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  // Like the Next.js fixture's matcher, only a navigation is rewritten.
  if (request.headers.get("next-router-prefetch")) {
    return NextResponse.next();
  }
  const destination = request.nextUrl.searchParams.get("mismatch-rewrite");
  return destination ? NextResponse.rewrite(new URL(destination, request.url)) : NextResponse.next();
}

export const config = { matcher: "/mismatching-prefetch/:path*" };
`,
  );
}

// The Next.js fixture as written:
// test/e2e/app-dir/concurrent-navigations/app/mismatching-prefetch/dynamic-page/[param]/page.tsx
// and proxy.ts. The static sibling and the boundary that never suspends must
// show in the prefetched shell with the fallback of the boundary that does.
async function writeNextProxyFixtureFiles(fixtureRoot: string, dynamicDir: string): Promise<void> {
  await fs.writeFile(
    path.join(fixtureRoot, "next.config.js"),
    `export default { cacheComponents: true };\n`,
  );
  await fs.writeFile(
    path.join(dynamicDir, "page.tsx"),
    `import { connection } from "next/server";
import { Suspense, type ReactNode } from "react";

export async function generateStaticParams() {
  return [{ param: "a" }, { param: "b" }];
}

async function DynamicContent({ children }: { children: ReactNode }) {
  await connection();
  return children;
}

export default async function Page({ params }: { params: Promise<{ param: string }> }) {
  const { param } = await params;
  return <>
    <div id={\`dynamic-page-static-\${param}\`}>{\`Static sibling \${param}\`}</div>
    <Suspense fallback={<div id={\`dynamic-page-wrong-loading-\${param}\`}>{\`Wrong loading \${param}\`}</div>}>
      <div id={\`dynamic-page-static-boundary-\${param}\`}>{\`Static boundary \${param}\`}</div>
    </Suspense>
    <Suspense fallback={<div id={\`dynamic-page-loading-\${param}\`}>{\`Loading \${param}...\`}</div>}>
      <DynamicContent>
        <div id={\`dynamic-page-content-\${param}\`}>{\`Dynamic page \${param}\`}</div>
      </DynamicContent>
    </Suspense>
  </>;
}
`,
  );
  await fs.writeFile(
    path.join(fixtureRoot, "proxy.ts"),
    `import { NextResponse, type NextRequest } from "next/server";

export default function proxy(request: NextRequest) {
  const destination = request.nextUrl.searchParams.get("mismatch-rewrite");
  return destination ? NextResponse.rewrite(new URL(destination, request.url)) : NextResponse.next();
}

// The matcher, not the proxy body, skips prefetches: Next.js tests it against
// the request before it strips the router's headers for the proxy.
export const config = {
  matcher: [{
    source: "/:path*",
    missing: [{ type: "header", key: "Next-Router-Prefetch" }],
  }],
};
`,
  );
}

/**
 * `middleware`: vinext's own variant, a page with loading.tsx and middleware
 * that skips prefetches in its body.
 * `next-proxy`: the Next.js fixture as written, a Cache Components page whose
 * own Suspense boundary holds the dynamic content and a proxy whose matcher
 * skips prefetches with `missing: Next-Router-Prefetch`.
 */
type FixtureVariant = "middleware" | "next-proxy";

async function writeFixture(fixtureRoot: string, variant: FixtureVariant): Promise<void> {
  const appDir = path.join(fixtureRoot, "app");
  const sourceDir = path.join(appDir, "mismatching-prefetch");
  const dynamicDir = path.join(sourceDir, "dynamic-page", "[param]");
  await fs.mkdir(dynamicDir, { recursive: true });
  await linkFixtureNodeModules(fixtureRoot);

  await fs.writeFile(
    path.join(fixtureRoot, "package.json"),
    `${JSON.stringify({ type: "module", dependencies: {} }, null, 2)}\n`,
  );
  await fs.writeFile(
    path.join(appDir, "layout.tsx"),
    `import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
  );
  await fs.writeFile(
    path.join(sourceDir, "page.tsx"),
    `"use client";

import Link from "next/link";
import { useState } from "react";

const href = "/mismatching-prefetch/dynamic-page/a?mismatch-rewrite=./b";

export default function Page() {
  const [visible, setVisible] = useState(false);
  return <main>
    <button id="reveal-link" onClick={() => setVisible(true)}>Reveal link</button>
    {visible ? <Link id="mismatch-link" href={href}>Navigate</Link> : null}
  </main>;
}
`,
  );
  if (variant === "next-proxy") {
    await writeNextProxyFixtureFiles(fixtureRoot, dynamicDir);
  } else {
    await writeMiddlewareFixtureFiles(fixtureRoot, dynamicDir);
  }

  const vinextSource = path.resolve(process.cwd(), "packages/vinext/src/index.ts");
  await fs.writeFile(
    path.join(fixtureRoot, "vite.config.ts"),
    `import { defineConfig } from "vite";
import vinext from ${JSON.stringify(pathToFileURL(vinextSource).href)};

export default defineConfig({ plugins: [vinext({ appDir: import.meta.dirname })] });
`,
  );
}

async function buildAndServeFixture(variant: FixtureVariant): Promise<ProductionApp> {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-mismatch-prefetch-"));
  await writeFixture(fixtureRoot, variant);

  const { createBuilder } = await import("vite");
  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: path.join(fixtureRoot, "vite.config.ts"),
    logLevel: "silent",
  });
  await builder.buildApp();

  const { runPrerender } = await import(
    pathToFileURL(path.resolve(process.cwd(), "packages/vinext/dist/build/run-prerender.js")).href
  );
  await runPrerender({ root: fixtureRoot });

  const { startProdServer } = await import(
    pathToFileURL(path.resolve(process.cwd(), "packages/vinext/dist/server/prod-server.js")).href
  );
  const started = await startProdServer({
    host: "127.0.0.1",
    port: 0,
    outDir: path.join(fixtureRoot, "dist"),
    noCompression: true,
  });

  return {
    baseUrl: `http://127.0.0.1:${started.port}`,
    fixtureRoot,
    server: started.server,
  };
}

test.setTimeout(90_000);

// Ported from Next.js:
// test/e2e/app-dir/concurrent-navigations/mismatching-prefetch.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/concurrent-navigations/mismatching-prefetch.test.ts
test("recovers when navigation middleware rewrites away from the prefetched route", async ({
  page,
}) => {
  const app = await buildAndServeFixture("middleware");

  try {
    await page.goto(`${app.baseUrl}/mismatching-prefetch`);
    await waitForAppRouterHydration(page);

    const prefetchResponse = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.headers()["next-router-prefetch"] === "1" &&
        response.url().includes("/mismatching-prefetch/dynamic-page/a?")
      );
    });
    await page.click("#reveal-link");
    expect((await prefetchResponse).ok()).toBe(true);

    await page.evaluate(() => {
      (window as Window & { __MISMATCH_PREFETCH_MARKER__?: boolean }).__MISMATCH_PREFETCH_MARKER__ =
        true;
    });
    const documentRequests: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document") {
        documentRequests.push(request.url());
      }
    });

    await page.click("#mismatch-link");
    await expect(page.locator("#dynamic-page-content-b")).toHaveText("Dynamic page b");
    expect(new URL(page.url()).pathname).toBe("/mismatching-prefetch/dynamic-page/a");
    expect(new URL(page.url()).search).toBe("?mismatch-rewrite=./b");
    expect(documentRequests).toEqual([]);
    expect(
      await page.evaluate(
        () =>
          (window as Window & { __MISMATCH_PREFETCH_MARKER__?: boolean })
            .__MISMATCH_PREFETCH_MARKER__,
      ),
    ).toBe(true);
  } finally {
    await closeServer(app.server);
    await fs.rm(app.fixtureRoot, { recursive: true, force: true });
  }
});

// The Next.js fixture as written (test/e2e/app-dir/concurrent-navigations,
// Cache Components and proxy.ts). Adapted from cloudflare/vinext#2852
// (@james-elicx). The proxy's matcher skips prefetches, so the prefetch
// carries page a's shell and only the navigation's dynamic request is
// rewritten to page b. Before the matcher saw the request's own
// Next-Router-Prefetch header, the proxy rewrote the prefetch too.
test("recovers when a proxy matcher rewrites only the navigation (Cache Components)", async ({
  page,
}) => {
  const app = await buildAndServeFixture("next-proxy");

  try {
    await page.goto(`${app.baseUrl}/mismatching-prefetch`);
    await waitForAppRouterHydration(page);

    const prefetchResponse = page.waitForResponse((response) => {
      const request = response.request();
      return (
        request.headers()["next-router-prefetch"] === "1" &&
        response.url().includes("/mismatching-prefetch/dynamic-page/a")
      );
    });
    await page.click("#reveal-link");
    const prefetched = await prefetchResponse;
    expect(prefetched.ok()).toBe(true);
    expect(await prefetched.text()).toContain("Loading a...");

    const documentRequests: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.resourceType() === "document") {
        documentRequests.push(request.url());
      }
    });

    // Hold the navigation's dynamic request so the prefetched shell of page a
    // can be checked before page b's content replaces it.
    let releaseDynamicRequest = () => {};
    const dynamicRequestReleased = new Promise<void>((resolve) => {
      releaseDynamicRequest = resolve;
    });
    const holdDynamicRequest = async (route: Route) => {
      const request = route.request();
      if (request.headers().rsc === "1" && !request.headers()["next-router-prefetch"]) {
        await dynamicRequestReleased;
      }
      await route.continue();
    };
    await page.route("**/mismatching-prefetch/dynamic-page/a**", holdDynamicRequest);

    try {
      await page.click("#mismatch-link");
      await expect(page.locator("#dynamic-page-static-a")).toHaveText("Static sibling a");
      await expect(page.locator("#dynamic-page-static-boundary-a")).toHaveText("Static boundary a");
      await expect(page.locator("#dynamic-page-loading-a")).toHaveText("Loading a...");
      await expect(page.locator("#dynamic-page-wrong-loading-a")).toHaveCount(0);
      releaseDynamicRequest();
      await expect(page.locator("#dynamic-page-content-b")).toHaveText("Dynamic page b");
    } finally {
      releaseDynamicRequest();
    }
    // A rewrite, not a redirect: the URL stays on page a.
    expect(new URL(page.url()).pathname).toBe("/mismatching-prefetch/dynamic-page/a");
    expect(new URL(page.url()).search).toBe("?mismatch-rewrite=./b");
    expect(documentRequests).toEqual([]);
  } finally {
    await closeServer(app.server);
    await fs.rm(app.fixtureRoot, { recursive: true, force: true });
  }
});
