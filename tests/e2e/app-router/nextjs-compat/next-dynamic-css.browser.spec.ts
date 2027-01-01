/**
 * Ported from Next.js:
 * test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts
 *
 * Plus vinext-specific parity coverage for issues #1515 and #1931:
 * - Client-side navigation & Server-Component next/dynamic()
 * - Route scoping (RSC-only on route A, next/dynamic-only on route B)
 * - Byte-identical distinct single-environment stylesheets (cssChunking parity)
 * - Dev CSS HMR preserving cascade order
 * - experimental.inlineCss: true (SSR + CSR error shell)
 * - Absolute assetPrefix across separate origin
 */
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, test } from "../../fixtures";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../../production-server";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-next-dynamic-css");

async function copyFixture(
  prefix: string,
  extra?: {
    nextConfig?: string;
    includeExtraRoutes?: boolean;
  },
): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  await fs.cp(FIXTURE_DIR, root, { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
  );
  await fs.symlink(
    path.resolve(process.cwd(), "node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );

  if (extra?.nextConfig) {
    await fs.writeFile(path.join(root, "next.config.mjs"), extra.nextConfig);
  }

  if (extra?.includeExtraRoutes) {
    const appDir = path.join(root, "app");

    // Home route for client-side navigation tests.
    await fs.writeFile(
      path.join(appDir, "page.tsx"),
      `import Link from "next/link";

export default function Home() {
  return (
    <main>
      <h1 id="home">Home</h1>
      <Link href="/page" id="go-to-page">Go to Page</Link>
      <Link href="/server-dynamic" id="go-to-server-dynamic">Go to Server Dynamic</Link>
      <Link href="/route-b" id="go-to-route-b">Go to Route B</Link>
    </main>
  );
}
`,
    );

    // Normal SSR route (no SSR throw) with next/dynamic + shared global/module CSS
    // called directly from a Server Component.
    const ssrDynamicDir = path.join(appDir, "server-dynamic");
    await fs.mkdir(ssrDynamicDir, { recursive: true });
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-global.css"),
      `.ssr-dyn-box { background: darkred; color: darkred; }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-server.module.css"),
      `.box { background: green; color: black; }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-comp.module.css"),
      `.box { background: green; color: black; border-top: 2px solid rgb(0, 0, 255); }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-comp.tsx"),
      `"use client";
import "./ssr-global.css";
import styles from "./ssr-comp.module.css";

export default function SsrDynamicComp() {
  return <p id="ssr-dyn-comp" className={\`ssr-dyn-box \${styles.box}\`}>Hello SSR Dynamic</p>;
}
`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "client-dynamic-comp.module.css"),
      `.box { background: rgb(0, 100, 0); color: rgb(255, 255, 255); }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "client-dynamic-comp.tsx"),
      `"use client";
import "./ssr-global.css";
import styles from "./client-dynamic-comp.module.css";

export default function ClientDynamicComp() {
  return <p id="ssr-client-dyn-comp" className={\`ssr-dyn-box \${styles.box}\`}>Hello Client Dynamic</p>;
}
`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "normal-client-btn.module.css"),
      `.btn { background: rgb(0, 0, 180); color: rgb(255, 255, 255); }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "normal-client-btn.tsx"),
      `"use client";
import { useState } from "react";
import styles from "./normal-client-btn.module.css";

export default function NormalClientBtn() {
  const [clicks, setClicks] = useState(0);
  return (
    <button
      id="normal-client-btn"
      className={styles.btn}
      onClick={() => setClicks((c) => c + 1)}
    >
      Clicks: {clicks}
    </button>
  );
}
`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-false-comp.module.css"),
      `.box { background: rgb(0, 128, 64); color: rgb(255, 255, 255); }\n`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "ssr-false-comp.tsx"),
      `"use client";
import "./ssr-global.css";
import styles from "./ssr-false-comp.module.css";

export default function SsrFalseComp() {
  return <p id="ssr-false-comp" className={\`ssr-dyn-box \${styles.box}\`}>Hello SSR False</p>;
}
`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "client-dynamic-host.tsx"),
      `"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";

const ClientDynamicComp = dynamic(() => import("./client-dynamic-comp"));
const SsrFalseComp = dynamic(() => import("./ssr-false-comp"), { ssr: false });

export default function ClientDynamicHost() {
  return (
    <>
      <Suspense>
        <ClientDynamicComp />
      </Suspense>
      <SsrFalseComp />
    </>
  );
}
`,
    );
    await fs.writeFile(
      path.join(ssrDynamicDir, "page.tsx"),
      `import dynamic from "next/dynamic";
import "./ssr-global.css";
import serverStyles from "./ssr-server.module.css";
import ClientDynamicHost from "./client-dynamic-host";
import NormalClientBtn from "./normal-client-btn";

const SsrDynamicComp = dynamic(() => import("./ssr-comp"));

export default function SsrDynamicPage() {
  return (
    <div>
      <p id="ssr-dyn-server" className={\`ssr-dyn-box \${serverStyles.box}\`}>Hello SSR Server</p>
      <NormalClientBtn />
      <SsrDynamicComp />
      <ClientDynamicHost />
    </div>
  );
}
`,
    );

    // Layout renders next/dynamic importing shared-above.css ABOVE {children},
    // where child RSC imports shared-above.css before child.module.css (P0-3).
    const aboveDir = path.join(appDir, "dynamic-above-rsc");
    await fs.mkdir(aboveDir, { recursive: true });
    await fs.writeFile(
      path.join(aboveDir, "shared-above.css"),
      `.above-box { background: darkred; color: darkred; }\n`,
    );
    await fs.writeFile(
      path.join(aboveDir, "nav-menu.module.css"),
      `.menu { background: rgb(0, 128, 0); color: rgb(0, 0, 0); }\n`,
    );
    await fs.writeFile(
      path.join(aboveDir, "nav-menu.tsx"),
      `"use client";
import "./shared-above.css";
import styles from "./nav-menu.module.css";

export default function NavMenu() {
  return <div id="above-nav-menu" className={\`above-box \${styles.menu}\`}>Nav Menu</div>;
}
`,
    );
    await fs.writeFile(
      path.join(aboveDir, "nav-host.tsx"),
      `"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";

const NavMenu = dynamic(() => import("./nav-menu"));

export default function NavHost() {
  return (
    <Suspense>
      <NavMenu />
    </Suspense>
  );
}
`,
    );
    await fs.writeFile(
      path.join(aboveDir, "layout.tsx"),
      `import type { ReactNode } from "react";
import NavHost from "./nav-host";

export default function AboveLayout({ children }: { children: ReactNode }) {
  return (
    <div>
      <NavHost />
      {children}
    </div>
  );
}
`,
    );
    await fs.writeFile(
      path.join(aboveDir, "child.module.css"),
      `.child { background: rgb(0, 128, 0); color: rgb(0, 0, 0); }\n`,
    );
    await fs.writeFile(
      path.join(aboveDir, "page.tsx"),
      `import "./shared-above.css";
import styles from "./child.module.css";

export default function AbovePage() {
  return <p id="above-child-rsc" className={\`above-box \${styles.child}\`}>Child RSC</p>;
}
`,
    );

    // Single-env -> cross-env shared -> single-env CSS sandwich (P0-4 Case 1).
    const sandwichDir = path.join(appDir, "sandwich-css");
    await fs.mkdir(sandwichDir, { recursive: true });
    await fs.writeFile(
      path.join(sandwichDir, "local-reset.css"),
      `.sandwich-box { border: 2px solid rgb(0, 0, 255); background: rgb(200, 200, 0); }\n`,
    );
    await fs.writeFile(
      path.join(sandwichDir, "sandwich.module.css"),
      `.box { background: rgb(0, 128, 0); color: rgb(0, 0, 0); }\n`,
    );
    await fs.writeFile(
      path.join(sandwichDir, "page.tsx"),
      `import "./local-reset.css";
import "../page/global.css";
import styles from "./sandwich.module.css";

export default function SandwichPage() {
  return (
    <p id="sandwich-box" className={\`sandwich-box global-class \${styles.box}\`}>
      Sandwich
    </p>
  );
}
`,
    );

    // Route-scoping regression:
    // Route A imports route-scoped.css in RSC only.
    // Route B imports route-scoped.css ONLY via a next/dynamic client component.
    const routeADir = path.join(appDir, "route-a");
    const routeBDir = path.join(appDir, "route-b");
    await fs.mkdir(routeADir, { recursive: true });
    await fs.mkdir(routeBDir, { recursive: true });
    await fs.writeFile(
      path.join(appDir, "route-scoped.css"),
      `.route-scoped-banner { background-color: rgb(0, 128, 128); color: rgb(255, 255, 255); }\n`,
    );
    await fs.writeFile(
      path.join(routeADir, "page.tsx"),
      `import "../route-scoped.css";

export default function RouteA() {
  return <p id="route-a" className="route-scoped-banner">Route A</p>;
}
`,
    );
    await fs.writeFile(
      path.join(routeBDir, "dynamic-banner.tsx"),
      `"use client";
import "../route-scoped.css";

export default function DynamicBanner() {
  return <p id="route-b-banner" className="route-scoped-banner">Route B Banner</p>;
}
`,
    );
    await fs.writeFile(
      path.join(routeBDir, "client-host.tsx"),
      `"use client";
import dynamic from "next/dynamic";
import { Suspense } from "react";

const DynamicBanner = dynamic(() => import("./dynamic-banner"));

export default function ClientHost() {
  return (
    <Suspense>
      <DynamicBanner />
    </Suspense>
  );
}
`,
    );
    await fs.writeFile(
      path.join(routeBDir, "page.tsx"),
      `import ClientHost from "./client-host";

export default function RouteB() {
  return <ClientHost />;
}
`,
    );

    // Byte-identical distinct single-environment stylesheets:
    // a.css (green) -> middle.css (red) -> b.css (byte-identical to a.css, green).
    const identicalDir = path.join(appDir, "identical-css");
    await fs.mkdir(identicalDir, { recursive: true });
    await fs.writeFile(path.join(identicalDir, "a.css"), `.id-order { color: rgb(0, 128, 0); }\n`);
    await fs.writeFile(
      path.join(identicalDir, "middle.css"),
      `.id-order { color: rgb(255, 0, 0); }\n`,
    );
    await fs.writeFile(path.join(identicalDir, "b.css"), `.id-order { color: rgb(0, 128, 0); }\n`);
    await fs.writeFile(
      path.join(identicalDir, "page.tsx"),
      `import "./a.css";
import "./middle.css";
import "./b.css";

export default function IdenticalCssPage() {
  return <p id="identical" className="id-order">Identical CSS Order</p>;
}
`,
    );
  }

  return root;
}

async function startStaticAssetServer(dir: string): Promise<{
  server: http.Server;
  origin: string;
}> {
  const mimeTypes: Record<string, string> = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".woff2": "font/woff2",
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
      const absPath = path.resolve(dir, relPath);
      if (!absPath.startsWith(dir)) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      try {
        const data = await fs.readFile(absPath);
        const ext = path.extname(absPath);
        res.statusCode = 200;
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Content-Type", mimeTypes[ext] ?? "application/octet-stream");
        res.end(data);
      } catch {
        res.statusCode = 404;
        res.end("Not Found");
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind static server");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

for (const mode of ["dev", "prod"] as const) {
  test.describe(`next-dynamic-css (${mode})`, () => {
    test.describe.configure({ mode: "serial" });

    let fixtureRoot = "";
    let server: ChildProductionServer | undefined;
    let devServer: ViteDevServer | undefined;
    let baseUrl = "";

    test.beforeAll(async () => {
      test.setTimeout(180_000);
      fixtureRoot = await copyFixture(`vinext-next-dynamic-css-${mode}-`, {
        includeExtraRoutes: true,
      });
      const vinext = (await import("../../../../packages/vinext/src/index.js")).default;
      if (mode === "prod") {
        const builder = await createBuilder({
          root: fixtureRoot,
          configFile: false,
          plugins: [vinext({ appDir: fixtureRoot })],
          logLevel: "silent",
        });
        await builder.buildApp();
        server = await startChildProductionServer(fixtureRoot);
        baseUrl = `http://127.0.0.1:${server.port}`;
      } else {
        devServer = await createServer({
          root: fixtureRoot,
          configFile: false,
          cacheDir: path.join(fixtureRoot, ".vite-cache"),
          plugins: [vinext({ appDir: fixtureRoot })],
          logLevel: "silent",
          server: {
            host: "127.0.0.1",
            port: 0,
            fs: { allow: [fixtureRoot, process.cwd()] },
          },
        });
        await devServer.listen();
        const address = devServer.httpServer?.address();
        if (!address || typeof address === "string") throw new Error("no dev server port");
        baseUrl = `http://127.0.0.1:${address.port}`;
      }
    });

    test.afterAll(async () => {
      if (server) await stopChildProductionServer(server);
      if (devServer) await devServer.close();
      if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
    });

    test("should have correct order of styles between global and css modules", async ({ page }) => {
      const failedResponses: string[] = [];
      page.on("response", (res) => {
        const pathname = new URL(res.url()).pathname;
        // /page intentionally throws during SSR in Inner2 (HTTP 500 error shell).
        if (res.status() >= 400 && pathname !== "/favicon.ico" && pathname !== "/page") {
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(`${baseUrl}/page`);
      const serverEl = page.locator("#server");
      await expect(serverEl).toHaveText("Hello Server");
      await expect(serverEl).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(serverEl).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(page.locator("#component")).toHaveText("Hello Component");
      expect(failedResponses).toEqual([]);
    });

    test("should have correct order of styles on client component that is sharing styles with next/dynamic", async ({
      page,
    }) => {
      await page.goto(`${baseUrl}/page`);
      const inner2 = page.locator("#inner2");
      await expect(inner2).toHaveText("Hello Inner 2");
      await expect(inner2).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(inner2).toHaveCSS("color", "rgb(0, 0, 0)");
    });

    test("should have correct order of styles on next/dynamic loaded component", async ({
      page,
    }) => {
      await page.goto(`${baseUrl}/page`);
      const component = page.locator("#component");
      await expect(component).toHaveText("Hello Component");
      await expect(component).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(component).toHaveCSS("color", "rgb(0, 0, 0)");
    });

    test("should have correct order of global styles between layout and pages", async ({
      page,
    }) => {
      await page.goto(`${baseUrl}/page`);
      const globalEl = page.locator("#global");
      await expect(globalEl).toHaveText("Hello Global");
      await expect(globalEl).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(globalEl).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    });

    test("should preserve stylesheet order across client-side navigation", async ({ page }) => {
      await page.goto(`${baseUrl}/`);
      await expect(page.locator("#home")).toHaveText("Home");
      await page.locator("#go-to-page").click();

      await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#server")).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#component")).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(page.locator("#inner2")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#inner2")).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    });

    test("should apply styles for Server Component next/dynamic, ssr:false, and normal client components after hydration", async ({
      page,
    }) => {
      await page.goto(`${baseUrl}/server-dynamic`);
      // Wait for ssr:false component to mount (proving hydration completed),
      // then interact with normal client button and verify its CSS was NOT wiped out.
      await expect(page.locator("#ssr-false-comp")).toHaveCSS(
        "background-color",
        "rgb(0, 128, 64)",
      );
      await page.locator("#normal-client-btn").click();
      await expect(page.locator("#normal-client-btn")).toHaveText("Clicks: 1");
      await expect(page.locator("#normal-client-btn")).toHaveCSS(
        "background-color",
        "rgb(0, 0, 180)",
      );
      await expect(page.locator("#ssr-dyn-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#ssr-dyn-comp")).toHaveCSS("background-color", "rgb(0, 128, 0)");

      await page.goto(`${baseUrl}/`);
      await page.locator("#go-to-server-dynamic").click();
      await expect(page.locator("#normal-client-btn")).toHaveCSS(
        "background-color",
        "rgb(0, 0, 180)",
      );
      await expect(page.locator("#ssr-dyn-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#ssr-dyn-comp")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#ssr-false-comp")).toHaveCSS(
        "background-color",
        "rgb(0, 128, 64)",
      );
    });

    test("should preserve cascade order when next/dynamic renders above a child RSC sharing global CSS", async ({
      page,
    }) => {
      await page.goto(`${baseUrl}/dynamic-above-rsc`);
      await expect(page.locator("#above-nav-menu")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(page.locator("#above-child-rsc")).toHaveCSS(
        "background-color",
        "rgb(0, 128, 0)",
      );
    });

    test("should deliver cross-env shared CSS when a route's only source is next/dynamic", async ({
      page,
    }) => {
      const failedResponses: string[] = [];
      page.on("response", (res) => {
        const pathname = new URL(res.url()).pathname;
        // /page intentionally throws during SSR in Inner2 (HTTP 500 error shell).
        if (res.status() >= 400 && pathname !== "/favicon.ico" && pathname !== "/page") {
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      await page.goto(`${baseUrl}/route-b`);
      const banner = page.locator("#route-b-banner");
      await expect(banner).toHaveText("Route B Banner");
      await expect(banner).toHaveCSS("background-color", "rgb(0, 128, 128)");
      await expect(banner).toHaveCSS("color", "rgb(255, 255, 255)");
      expect(failedResponses).toEqual([]);
    });

    if (mode === "prod") {
      test("should preserve cascade order for byte-identical distinct single-env stylesheets", async ({
        page,
      }) => {
        await page.goto(`${baseUrl}/identical-css`);
        await expect(page.locator("#identical")).toHaveCSS("color", "rgb(0, 128, 0)");
      });

      test("should preserve cascade order for single-env -> cross-env -> single-env CSS sandwich", async ({
        page,
      }) => {
        await page.goto(`${baseUrl}/sandwich-css`);
        await expect(page.locator("#sandwich-box")).toHaveCSS("border-top-color", "rgb(0, 0, 255)");
        await expect(page.locator("#sandwich-box")).toHaveCSS("background-color", "rgb(0, 128, 0)");
      });
    }

    if (mode === "dev") {
      test("should apply dev CSS HMR in place without breaking cascade order", async ({ page }) => {
        await page.goto(`${baseUrl}/page`);
        await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
        await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");

        const globalCssPath = path.join(fixtureRoot, "app/page/global.css");
        const original = await fs.readFile(globalCssPath, "utf8");
        try {
          await fs.writeFile(
            globalCssPath,
            `${original}\n.global-class { border-left: 4px solid rgb(0, 0, 255); }\n`,
          );
          await expect(page.locator("#server")).toHaveCSS("border-left-color", "rgb(0, 0, 255)");
          await expect(page.locator("#component")).toHaveCSS("border-left-color", "rgb(0, 0, 255)");
          // Modify an existing property to verify no stale duplicate `<link>` overrides the HMR update.
          await fs.writeFile(
            globalCssPath,
            `${original}\n.global-class { border-left: 4px solid rgb(255, 0, 0); }\n`,
          );
          await expect(page.locator("#server")).toHaveCSS("border-left-color", "rgb(255, 0, 0)");
          await expect(page.locator("#component")).toHaveCSS("border-left-color", "rgb(255, 0, 0)");
          const globalLinkCount = await page.evaluate(
            () =>
              Array.from(document.head.querySelectorAll('link[rel="stylesheet"]')).filter(
                (link) => {
                  const href =
                    link.getAttribute("data-vinext-css-url") ?? link.getAttribute("href");
                  return Boolean(href && href.includes("/app/page/global.css"));
                },
              ).length,
          );
          expect(globalLinkCount).toBe(1);
          // Global CSS must still lose to CSS Modules after HMR reload.
          await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
          await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");
        } finally {
          await fs.writeFile(globalCssPath, original);
        }
      });
    }
  });
}

test.describe("next-dynamic-css (prod, experimental.inlineCss)", () => {
  test.describe.configure({ mode: "serial" });

  let fixtureRoot = "";
  let server: ChildProductionServer | undefined;
  let baseUrl = "";

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    fixtureRoot = await copyFixture("vinext-next-dynamic-css-inline-", {
      includeExtraRoutes: true,
      nextConfig: `export default { experimental: { inlineCss: true } };\n`,
    });
    const vinext = (await import("../../../../packages/vinext/src/index.js")).default;
    const builder = await createBuilder({
      root: fixtureRoot,
      configFile: false,
      plugins: [vinext({ appDir: fixtureRoot })],
      logLevel: "silent",
    });
    await builder.buildApp();
    server = await startChildProductionServer(fixtureRoot);
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  test.afterAll(async () => {
    if (server) await stopChildProductionServer(server);
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  test("inlines dynamic CSS on SSR route without duplicate link overriding cascade", async ({
    page,
  }) => {
    const html = await (await fetch(`${baseUrl}/server-dynamic`)).text();
    expect(html).toContain("<style");
    expect(html).toContain('data-precedence="dynamic"');

    await page.goto(`${baseUrl}/server-dynamic`);
    await expect(page.locator("#ssr-dyn-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#ssr-dyn-comp")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#ssr-client-dyn-comp")).toHaveCSS(
      "background-color",
      "rgb(0, 100, 0)",
    );
    await expect(page.locator("#ssr-false-comp")).toHaveCSS("background-color", "rgb(0, 128, 64)");

    const unprecedencedLinks = await page.evaluate(
      () => document.head.querySelectorAll('link[rel="stylesheet"]:not([data-precedence])').length,
    );
    expect(unprecedencedLinks).toBe(0);
  });

  test("preserves cascade order on CSR error shell under experimental.inlineCss", async ({
    page,
  }) => {
    await page.goto(`${baseUrl}/page`);
    await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#inner2")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });
});

test.describe("next-dynamic-css (prod, basePath + experimental.inlineCss)", () => {
  test.describe.configure({ mode: "serial" });

  let fixtureRoot = "";
  let server: ChildProductionServer | undefined;
  let baseUrl = "";

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    fixtureRoot = await copyFixture("vinext-next-dynamic-css-basepath-inline-", {
      includeExtraRoutes: true,
      nextConfig: `export default { basePath: "/docs", experimental: { inlineCss: true } };\n`,
    });
    const vinext = (await import("../../../../packages/vinext/src/index.js")).default;
    const builder = await createBuilder({
      root: fixtureRoot,
      configFile: false,
      plugins: [vinext({ appDir: fixtureRoot })],
      logLevel: "silent",
    });
    await builder.buildApp();
    server = await startChildProductionServer(fixtureRoot);
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  test.afterAll(async () => {
    if (server) await stopChildProductionServer(server);
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  test("inlines dynamic CSS under basePath and preserves cascade order", async ({ page }) => {
    const html = await (await fetch(`${baseUrl}/docs/server-dynamic`)).text();
    expect(html).toContain("<style");
    expect(html).toContain('data-precedence="dynamic"');

    await page.goto(`${baseUrl}/docs/server-dynamic`);
    await expect(page.locator("#ssr-dyn-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#ssr-dyn-comp")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#ssr-client-dyn-comp")).toHaveCSS(
      "background-color",
      "rgb(0, 100, 0)",
    );

    await page.goto(`${baseUrl}/docs/page`);
    await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#inner2")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });
});

test.describe("next-dynamic-css (prod, absolute assetPrefix)", () => {
  test.describe.configure({ mode: "serial" });

  let fixtureRoot = "";
  let server: ChildProductionServer | undefined;
  let assetServer: http.Server | undefined;
  let assetOrigin = "";
  let baseUrl = "";

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    fixtureRoot = await copyFixture("vinext-next-dynamic-css-prefix-");
    const startedAsset = await startStaticAssetServer(path.join(fixtureRoot, "dist/client"));
    assetServer = startedAsset.server;
    assetOrigin = startedAsset.origin;

    await fs.writeFile(
      path.join(fixtureRoot, "next.config.mjs"),
      `export default { assetPrefix: ${JSON.stringify(assetOrigin)} };\n`,
    );

    const vinext = (await import("../../../../packages/vinext/src/index.js")).default;
    const builder = await createBuilder({
      root: fixtureRoot,
      configFile: false,
      plugins: [vinext({ appDir: fixtureRoot })],
      logLevel: "silent",
    });
    await builder.buildApp();
    server = await startChildProductionServer(fixtureRoot);
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  test.afterAll(async () => {
    if (server) await stopChildProductionServer(server);
    if (assetServer) {
      await new Promise<void>((resolve) => assetServer!.close(() => resolve()));
    }
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  test("preserves cascade order and loads all stylesheets from absolute assetPrefix without 404s", async ({
    page,
  }) => {
    const failedResponses: string[] = [];
    page.on("response", (res) => {
      const pathname = new URL(res.url()).pathname;
      // /page intentionally throws during SSR in Inner2 (HTTP 500 error shell).
      if (res.status() >= 400 && pathname !== "/favicon.ico" && pathname !== "/page") {
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`${baseUrl}/page`);
    await expect(page.locator("#server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#server")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("#inner2")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#inner2")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("#component")).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(page.locator("#component")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");

    const hrefs = await page.evaluate(() =>
      Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).map(
        (l) => l.getAttribute("href"),
      ),
    );
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(href).toMatch(new RegExp(`^${assetOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
    }
    expect(failedResponses).toEqual([]);
  });
});
