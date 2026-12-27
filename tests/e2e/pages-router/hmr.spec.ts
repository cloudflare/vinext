import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, type Page, type Route } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite-plus";
import { symlinkDir } from "../../symlink-dir";
import { waitForHydration } from "../helpers";

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4173";
const pagePath = path.resolve(process.cwd(), "tests/fixtures/pages-basic/pages/hmr-state.tsx");
const mdxPagePath = path.resolve(process.cwd(), "tests/fixtures/pages-basic/pages/hmr-mdx.mdx");

// Vite's chokidar watcher drops a file's change event that lands within 50ms of
// the previous one and never emits a trailing event, so an edit saved right
// after the previous one rendered can be lost on Linux. Wait out that window
// (with headroom for a busy dev server) before every fixture edit.
// https://github.com/paulmillr/chokidar/blob/3.6.0/index.js
const WATCHER_CHANGE_SETTLE_MS = 200;

async function editFixture(filePath: string, content: string): Promise<void> {
  await sleep(WATCHER_CHANGE_SETTLE_MS);
  await writeFile(filePath, content);
}

async function expectHmrHead(
  page: Page,
  content: string,
  title: string,
  position: "before-document" | "after-document",
): Promise<void> {
  const hmrHead = page.locator('meta[name="hmr-head"]');
  await expect(hmrHead).toHaveCount(1);
  await expect(hmrHead).toHaveAttribute("content", content);
  await expect(page.locator("title")).toHaveCount(1);
  await expect(page).toHaveTitle(title);

  const positions = await page.locator("head").evaluate((head) => {
    const children = [...head.children];
    return [
      'meta[charset="utf-8"]',
      'meta[name="viewport"]',
      "title",
      'meta[name="hmr-head"]',
      'meta[name="description"]',
    ].map((selector) => children.findIndex((child) => child.matches(selector)));
  });
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions[0]).toBeLessThan(positions[1]!);
  expect(positions[1]).toBeLessThan(positions[2]!);
  if (position === "before-document") {
    expect(positions[2]).toBeLessThan(positions[3]!);
    expect(positions[3]).toBeLessThan(positions[4]!);
  } else {
    // Next.js's head-manager appends genuinely changed tags after unmanaged
    // custom Document children during Fast Refresh.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/head-manager.ts
    expect(positions[2]).toBeLessThan(positions[4]!);
    expect(positions[4]).toBeLessThan(positions[3]!);
  }
}

async function getHmrEffectCount(page: Page): Promise<number> {
  return await page.evaluate(
    () => (window as typeof window & { __HMR_EFFECT_COUNT__?: number }).__HMR_EFFECT_COUNT__ ?? 0,
  );
}

async function waitForHmrEffectAfter(page: Page, previousCount: number): Promise<void> {
  await expect.poll(() => getHmrEffectCount(page)).toBeGreaterThan(previousCount);
}

// Ported from Next.js:
// test/development/pages-dir/custom-app-hmr/index.test.ts
// test/development/basic/hmr/run-error-recovery-hmr-test.util.ts
// https://github.com/vercel/next.js/tree/canary/test/development/pages-dir/custom-app-hmr
test("Pages Fast Refresh preserves state and recovers from syntax errors", async ({ page }) => {
  const original = await readFile(pagePath, "utf8");

  try {
    await page.goto(`${BASE}/hmr-state`);
    await waitForHydration(page);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    await page.evaluate(() => {
      const target = window as typeof window & {
        __HMR_HEAD_NODE__?: Element | null;
        __HMR_TITLE_NODE__?: Element | null;
      };
      target.__HMR_HEAD_NODE__ = document.querySelector('meta[name="hmr-head"]');
      target.__HMR_TITLE_NODE__ = document.querySelector("title");
    });
    const clickEffectCount = await getHmrEffectCount(page);
    await page.getByTestId("increment").click();
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    await waitForHmrEffectAfter(page, clickEffectCount);
    await page.evaluate(() => {
      (window as unknown as { __HMR_MARKER__: true }).__HMR_MARKER__ = true;
    });

    const versionTwo = original.replace(">Version one</h1>", ">Version two</h1>");
    const bodyEffectCount = await getHmrEffectCount(page);
    await editFixture(pagePath, versionTwo);
    await expect(page.getByTestId("version")).toHaveText("Version two");
    await waitForHmrEffectAfter(page, bodyEffectCount);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    const remounted = versionTwo
      .replace('key="head-instance-one"', 'key="head-instance-two"')
      .replace(">Version two</h1>", ">Version remounted</h1>");
    const remountEffectCount = await getHmrEffectCount(page);
    await editFixture(pagePath, remounted);
    await expect(page.getByTestId("version")).toHaveText("Version remounted");
    await waitForHmrEffectAfter(page, remountEffectCount);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    expect(
      await page.evaluate(() => {
        const target = window as typeof window & {
          __HMR_HEAD_NODE__?: Element | null;
          __HMR_TITLE_NODE__?: Element | null;
        };
        return (
          target.__HMR_HEAD_NODE__ === document.querySelector('meta[name="hmr-head"]') &&
          target.__HMR_TITLE_NODE__ === document.querySelector("title")
        );
      }),
    ).toBe(true);

    const changedHead = remounted
      .replace('content="Head version one"', 'content="Head version two"')
      .replace("HMR title one", "HMR title two");
    await editFixture(pagePath, changedHead);
    await expectHmrHead(page, "Head version two", "HMR title two", "after-document");
    expect(
      await page.evaluate(() => {
        const target = window as typeof window & {
          __HMR_HEAD_NODE__?: Element | null;
          __HMR_TITLE_NODE__?: Element | null;
        };
        return {
          headReplaced:
            target.__HMR_HEAD_NODE__ !== document.querySelector('meta[name="hmr-head"]'),
          titlePreserved: target.__HMR_TITLE_NODE__ === document.querySelector("title"),
        };
      }),
    ).toEqual({ headReplaced: true, titlePreserved: true });
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    await editFixture(pagePath, original.replace("return (", "return <<<BROKEN>>> ("));
    await page.waitForTimeout(1_000);

    await editFixture(
      pagePath,
      original
        .replace("Head version one", "Head version recovered")
        .replace("HMR title one", "HMR title recovered")
        .replace("Version one", "Version recovered"),
    );
    await expect(page.getByTestId("version")).toHaveText("Version recovered");
    await expectHmrHead(page, "Head version recovered", "HMR title recovered", "after-document");
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);
  } finally {
    await editFixture(pagePath, original);
  }
});

// Ported from Next.js:
// test/development/acceptance/ReactRefreshRegression.test.ts
// https://github.com/vercel/next.js/blob/canary/test/development/acceptance/ReactRefreshRegression.test.ts
test("Pages Fast Refresh updates MDX routes without a full reload", async ({ page }) => {
  const original = await readFile(mdxPagePath, "utf8");

  try {
    await page.goto(`${BASE}/hmr-mdx`);
    await waitForHydration(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version one");
    await page.evaluate(() => {
      (window as unknown as { __HMR_MARKER__: true }).__HMR_MARKER__ = true;
    });

    await editFixture(mdxPagePath, original.replace("version one", "version two"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version two");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    await editFixture(mdxPagePath, original.replace("version one", "version three"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version three");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);
  } finally {
    await editFixture(mdxPagePath, original);
  }
});

// Ported from Next.js:
// test/development/hmr-data-change-during-navigation/hmr-data-change-during-navigation.test.ts
// https://github.com/vercel/next.js/blob/canary/test/development/hmr-data-change-during-navigation/hmr-data-change-during-navigation.test.ts
test.describe("hmr-data-change-during-navigation", () => {
  let fixtureRoot: string;
  let server: ViteDevServer;
  let baseUrl: string;
  let aDataPath: string;
  let pDataPath: string;

  const INITIAL_A_DATA = `export const data = 'a one'\n`;
  const INITIAL_P_DATA = `export const data = 'p one'\n`;

  function watchServerOnlyChange(page: Page, targetPage: string): () => boolean {
    let announced = false;
    page.on("websocket", (ws) => {
      ws.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string" || !payload.startsWith("{")) return;
        try {
          const message = JSON.parse(payload) as {
            type?: string;
            event?: string;
            data?: { pages?: unknown };
          };
          if (
            message.type === "custom" &&
            message.event === "vinext:pages-server-only-changes" &&
            Array.isArray(message.data?.pages) &&
            message.data.pages.includes(targetPage)
          ) {
            announced = true;
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });
    });
    return () => announced;
  }

  test.beforeAll(async () => {
    fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "vinext-hmr-data-nav-"));
    aDataPath = path.join(fixtureRoot, "lib", "a-data.ts");
    pDataPath = path.join(fixtureRoot, "lib", "p-data.ts");
    symlinkDir(
      path.resolve(process.cwd(), "tests/fixtures/pages-basic/node_modules"),
      path.join(fixtureRoot, "node_modules"),
    );
    await mkdir(path.join(fixtureRoot, "lib"), { recursive: true });
    await mkdir(path.join(fixtureRoot, "pages", "api"), { recursive: true });
    await writeFile(aDataPath, INITIAL_A_DATA);
    await writeFile(pDataPath, INITIAL_P_DATA);
    await writeFile(
      path.join(fixtureRoot, "vite.config.mjs"),
      `import { defineConfig } from "vite-plus";
import vinext from "vinext";

export default defineConfig({
  plugins: [vinext()],
});
`,
    );
    await writeFile(
      path.join(fixtureRoot, "next.config.mjs"),
      `export default {
  async rewrites() {
    return [{ source: "/hard-204", destination: "/api/no-content" }];
  },
};\n`,
    );
    await writeFile(
      path.join(fixtureRoot, "pages", "api", "no-content.ts"),
      `import type { NextApiRequest, NextApiResponse } from "next";

export default function handler(_req: NextApiRequest, res: NextApiResponse) {
  res.status(204).end();
}
`,
    );
    await writeFile(
      path.join(fixtureRoot, "pages", "b.tsx"),
      `export function getServerSideProps() {
  return { props: { data: "b" } };
}

export default function B({ data }: { data: string }) {
  return <p id="b-data">{data}</p>;
}
`,
    );
    await writeFile(
      path.join(fixtureRoot, "pages", "p.tsx"),
      `import { data } from "../lib/p-data";

export function getServerSideProps() {
  return { props: { data } };
}

export default function P({ data }: { data: string }) {
  return <p id="p-data">{data}</p>;
}
`,
    );
    await writeFile(
      path.join(fixtureRoot, "pages", "index.tsx"),
      `import Link from "next/link";
import { useRouter } from "next/router";
import { data } from "../lib/a-data";

export function getServerSideProps() {
  return { props: { data } };
}

export default function Home({ data }: { data: string }) {
  const router = useRouter();
  return (
    <main>
      <p id="a-data">{data}</p>
      <Link id="to-p" href="/p">
        go to /p
      </Link>
      <Link id="to-b" href="/b">
        go to /b
      </Link>
      <button
        id="cancel-via-abort"
        onClick={() => {
          const abort = (url: string) => {
            if (url === "/b?aborted=1") {
              router.events.off("routeChangeStart", abort);
              throw new Error("Abort navigation");
            }
          };
          router.events.on("routeChangeStart", abort);
          router.push("/b?aborted=1").catch(() => {});
        }}
      >
        cancel
      </button>
      <button
        id="shallow"
        onClick={() => router.replace("/?tab=1", undefined, { shallow: true })}
      >
        shallow
      </button>
      <button
        id="to-p-shallow"
        onClick={() => router.push("/p", undefined, { shallow: true })}
      >
        shallow to /p
      </button>
      <button id="to-api-204" onClick={() => router.push("/api/no-content")}>
        api 204
      </button>
      <button id="to-hard-204" onClick={() => router.push("/hard-204")}>
        hard 204
      </button>
    </main>
  );
}
`,
    );

    server = await createServer({
      root: fixtureRoot,
      cacheDir: path.join(fixtureRoot, ".vite"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Expected dev server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  test.afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
  });

  test("refreshes a page's data when it changes while navigating to it", async ({
    page,
    request,
  }) => {
    // Compile /p first so its server-side data is watched for changes.
    expect(await (await request.get(`${baseUrl}/p`)).text()).toContain("p one");

    const isAnnounced = watchServerOnlyChange(page, "/p");
    let held: (() => Promise<void>) | undefined;

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      if (held) return route.continue();
      const response = await route.fetch();
      held = () => route.fulfill({ response });
    });

    try {
      await page.locator("#to-p").click();
      await expect.poll(() => Boolean(held)).toBe(true);

      await editFixture(pDataPath, `export const data = 'p two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      await held!();
      await expect(page.locator("#p-data")).toHaveText("p two");
    } finally {
      await editFixture(pDataPath, INITIAL_P_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/p`)).text())
        .toContain("p one");
    }
  });

  test("refreshes the current page's data when a change arrives during a canceled navigation", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/b`)).text()).toContain("b");

    const isAnnounced = watchServerOnlyChange(page, "/");
    let held: (() => Promise<void>) | undefined;

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);
    await expect(page.locator("#a-data")).toHaveText("a one");
    await page.evaluate(() => {
      (window as Window & { __noReload?: boolean }).__noReload = true;
    });

    await page.route(/\/_next\/data\/.*\/b\.json/, async (route: Route) => {
      const response = await route.fetch();
      held = () => route.fulfill({ response });
    });

    try {
      await page.locator("#to-b").click();
      await expect.poll(() => Boolean(held)).toBe(true);

      await editFixture(aDataPath, `export const data = 'a two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      // Cancel the in-flight navigation to /b with a replacement navigation
      // that aborts in routeChangeStart, leaving / displayed.
      await page.locator("#cancel-via-abort").click();

      await expect(page.locator("#a-data")).toHaveText("a two");
      expect(
        await page.evaluate(() => (window as Window & { __noReload?: boolean }).__noReload),
      ).toBe(true);
    } finally {
      await held?.().catch(() => {});
      await editFixture(aDataPath, INITIAL_A_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/`)).text())
        .toContain("a one");
    }
  });

  test("refreshes the current page's data after a shallow navigation cancels a pending navigation", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/`)).text()).toContain("a one");
    expect(await (await request.get(`${baseUrl}/b`)).text()).toContain("b");

    const isAnnounced = watchServerOnlyChange(page, "/");
    let held: (() => Promise<void>) | undefined;

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);
    await expect(page.locator("#a-data")).toHaveText("a one");
    await page.evaluate(() => {
      (window as Window & { __noReload?: boolean }).__noReload = true;
    });

    await page.route(/\/_next\/data\/.*\/b\.json/, async (route: Route) => {
      const response = await route.fetch();
      held = () => route.fulfill({ response });
    });

    try {
      await page.locator("#to-b").click();
      await expect.poll(() => Boolean(held)).toBe(true);

      await editFixture(aDataPath, `export const data = 'a two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      // A shallow navigation cancels /b and completes on / without fetching data.
      await page.locator("#shallow").click();

      await expect(page.locator("#a-data")).toHaveText("a two");
      expect(
        await page.evaluate(() => (window as Window & { __noReload?: boolean }).__noReload),
      ).toBe(true);
    } finally {
      await held?.().catch(() => {});
      await editFixture(aDataPath, INITIAL_A_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/`)).text())
        .toContain("a one");
    }
  });

  test("does not trigger a spurious refresh on a cross-route shallow navigation", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/p`)).text()).toContain("p one");

    const isAnnounced = watchServerOnlyChange(page, "/p");
    let pDataRequests = 0;
    const refreshLogs: string[] = [];
    page.on("console", (msg) => {
      if (msg.text().includes("Refreshing page data")) {
        refreshLogs.push(msg.text());
      }
    });

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      pDataRequests += 1;
      return route.continue();
    });

    try {
      await editFixture(pDataPath, `export const data = 'p two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      // Cross-route navigation with `{ shallow: true }` still fetches `/p`'s
      // fresh data, so it should not schedule a redundant HMR refresh.
      await page.locator("#to-p-shallow").click();
      await expect(page.locator("#p-data")).toHaveText("p two");

      // Flush macrotasks / frames so any spurious refresh would have started.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );

      expect(pDataRequests).toBe(1);
      expect(refreshLogs).toEqual([]);
    } finally {
      await editFixture(pDataPath, INITIAL_P_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/p`)).text())
        .toContain("p one");
    }
  });

  test("still refreshes data after a hard navigation that does not unload the page", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/`)).text()).toContain("a one");

    let apiStatus: number | undefined;
    page.on("response", (res) => {
      if (res.url().endsWith("/api/no-content")) {
        apiStatus = res.status();
      }
    });

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);
    await expect(page.locator("#a-data")).toHaveText("a one");
    await page.evaluate(() => {
      (window as Window & { __noReload?: boolean }).__noReload = true;
    });

    try {
      // Navigating to an API route triggers a hard navigation whose promise
      // never settles; a 204 response leaves the current document loaded.
      await page.locator("#to-api-204").click();
      await expect.poll(() => apiStatus).toBe(204);

      await editFixture(aDataPath, `export const data = 'a two'\n`);
      await expect(page.locator("#a-data")).toHaveText("a two");
      expect(
        await page.evaluate(() => (window as Window & { __noReload?: boolean }).__noReload),
      ).toBe(true);
    } finally {
      await editFixture(aDataPath, INITIAL_A_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/`)).text())
        .toContain("a one");
    }
  });

  test("refreshes the current page's data when a change arrives during a non-unloading hard navigation", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/`)).text()).toContain("a one");

    const isAnnounced = watchServerOnlyChange(page, "/");
    let hardStatus: number | undefined;
    let held: (() => Promise<void>) | undefined;
    page.on("response", (res) => {
      if (res.url().endsWith("/hard-204")) {
        hardStatus = res.status();
      }
    });

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);
    await expect(page.locator("#a-data")).toHaveText("a one");
    await page.evaluate(() => {
      (window as Window & { __noReload?: boolean }).__noReload = true;
    });

    await page.route(/\/hard-204$/, async (route: Route) => {
      if (held) return route.continue();
      const response = await route.fetch();
      held = () => route.fulfill({ response });
    });

    try {
      await page.locator("#to-hard-204").click();
      await expect.poll(() => Boolean(held)).toBe(true);

      await editFixture(aDataPath, `export const data = 'a two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      await held!();
      await expect.poll(() => hardStatus).toBe(204);
      await expect(page.locator("#a-data")).toHaveText("a two");
      expect(
        await page.evaluate(() => (window as Window & { __noReload?: boolean }).__noReload),
      ).toBe(true);
    } finally {
      await held?.().catch(() => {});
      await editFixture(aDataPath, INITIAL_A_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/`)).text())
        .toContain("a one");
    }
  });

  test("fetches fresh data when re-navigating to a page after a server-side change", async ({
    page,
    request,
  }) => {
    expect(await (await request.get(`${baseUrl}/p`)).text()).toContain("p one");

    const isAnnounced = watchServerOnlyChange(page, "/p");
    let held: (() => Promise<void>) | undefined;

    await page.goto(`${baseUrl}/`);
    await waitForHydration(page);

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      if (held) return route.continue();
      // Hold the first pre-edit fetch while a second navigation to `/p` starts.
      const response = await route.fetch();
      held = () => route.fulfill({ response });
    });

    try {
      await page.locator("#to-p").click();
      await expect.poll(() => Boolean(held)).toBe(true);

      await editFixture(pDataPath, `export const data = 'p two'\n`);
      await expect.poll(isAnnounced).toBe(true);

      // Re-navigate to `/p` while the first fetch is still in flight; it must
      // not reuse the pre-edit promise and mark stale data as fresh.
      await page.locator("#to-p").click();
      await expect(page.locator("#p-data")).toHaveText("p two");
    } finally {
      await held?.().catch(() => {});
      await editFixture(pDataPath, INITIAL_P_DATA);
      await expect
        .poll(async () => await (await request.get(`${baseUrl}/p`)).text())
        .toContain("p one");
    }
  });
});
