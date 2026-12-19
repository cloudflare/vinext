import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { waitForHydration } from "../helpers";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("Worker Pages HMR reloads the middleware matcher after hydration", async ({ page }) => {
  const middleware = path.resolve("examples/pages-router-cloudflare/middleware.ts");
  const original = await readFile(middleware, "utf8");
  const hydration = signal();
  const pageModule = signal();
  const connected = signal();
  const fullReload = signal();
  const documents: string[] = [];
  let middlewareEdited = false;
  const matcherSources = () =>
    page.evaluate(() => {
      const matcher = window.__VINEXT_MIDDLEWARE_MATCHER__;
      return Array.isArray(matcher)
        ? matcher.map((entry) => (typeof entry === "string" ? entry : entry.source))
        : [];
    });

  await page.addInitScript(() => {
    window.addEventListener("beforeunload", () => {
      sessionStorage.setItem("hmr-hydrated-before-reload", String(Boolean(window.__NEXT_HYDRATED)));
    });
  });
  page.on("request", (request) => {
    if (request.isNavigationRequest()) documents.push(request.url());
  });
  page.on("websocket", (ws) => {
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const { type } = JSON.parse(payload);
      if (type === "connected") connected.resolve();
      if (type === "full-reload") fullReload.resolve();
    });
  });
  await page.route(
    (url) => url.pathname.endsWith("/pages/about.tsx"),
    async (route) => {
      pageModule.resolve();
      await hydration.promise;
      await route.continue();
    },
  );

  try {
    await page.goto("/about", { waitUntil: "commit" });
    await Promise.all([pageModule.promise, connected.promise]);
    expect((await page.request.get("/about")).headers()["x-mw-ran"]).toBe("true");
    await writeFile(middleware, original.replace('"/about",', '"/newtarget",'));
    middlewareEdited = true;
    await fullReload.promise;
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();
    expect(documents).toHaveLength(1);
    const reloaded = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    hydration.resolve();

    await reloaded;
    expect(await page.evaluate(() => sessionStorage.getItem("hmr-hydrated-before-reload"))).toBe(
      "true",
    );
    expect(documents).toHaveLength(2);
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
    await waitForHydration(page);
    expect(await matcherSources()).toContain("/newtarget");
    expect(await matcherSources()).not.toContain("/about");
    expect((await page.request.get("/about")).headers()["x-mw-ran"]).toBeUndefined();

    // Let the restore's full reload finish before the next test connects.
    const restored = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    await writeFile(middleware, original);
    middlewareEdited = false;
    await restored;
    await waitForHydration(page);
    expect(await matcherSources()).toContain("/about");
  } finally {
    hydration.resolve();
    if (middlewareEdited) await writeFile(middleware, original);
  }
});

test("Worker Pages HMR refreshes a server-only dependency without reloading", async ({ page }) => {
  const dependency = path.resolve("examples/pages-router-cloudflare/lib/server-only-data.ts");
  const original = await readFile(dependency, "utf8");
  const token = /"VINEXT_SERVER_ONLY_DATA_TOKEN_[^"]+"/.exec(original)![0];
  const tokenLength = token.length - 2;
  const hydration = signal();
  const pageModule = signal();
  const connected = signal();
  const receivedUpdate = signal();
  let documentRequests = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest()) documentRequests++;
  });
  page.on("websocket", (ws) => {
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const { type, event, data } = JSON.parse(payload);
      if (type === "connected") connected.resolve();
      if (event === "vinext:pages-data-update" && data.includes("/server-only-data-export")) {
        receivedUpdate.resolve();
      }
    });
  });
  await page.route(
    (url) => url.pathname.endsWith("/pages/server-only-data-export.tsx"),
    async (route) => {
      const response = await route.fetch();
      pageModule.resolve();
      await hydration.promise;
      await route.fulfill({ response });
    },
  );

  try {
    await page.goto("/server-only-data-export", { waitUntil: "commit" });
    await Promise.all([pageModule.promise, connected.promise]);
    await writeFile(dependency, original.replace(token, token.slice(0, -1) + 'x"'));
    await receivedUpdate.promise;
    await expect(page.getByTestId("token-length")).toHaveText(String(tokenLength));
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();
    hydration.resolve();
    await expect(page.getByTestId("hydrated")).toHaveText("yes");
    await expect(page.getByTestId("token-length")).toHaveText(String(tokenLength + 1), {
      timeout: 15_000,
    });
    expect(documentRequests).toBe(1);

    await writeFile(dependency, original.replace(token, token.slice(0, -1) + 'xx"'));
    await expect(page.getByTestId("token-length")).toHaveText(String(tokenLength + 2), {
      timeout: 15_000,
    });
    expect(documentRequests).toBe(1);
  } finally {
    hydration.resolve();
    await writeFile(dependency, original);
  }
});

test("Worker Pages HMR refreshes the client route manifest on add and remove", async ({ page }) => {
  const route = "/hmr-new-worker-route";
  const file = path.resolve("examples/pages-router-cloudflare/pages/hmr-new-worker-route.tsx");
  const hasRoute = () =>
    page.evaluate((route) => Boolean(window.__VINEXT_PAGE_LOADERS__?.[route]), route);
  const nextDocument = () =>
    page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
  let created = false;

  try {
    await page.goto("/about");
    await waitForHydration(page);
    expect(await hasRoute()).toBe(false);

    const added = nextDocument();
    await writeFile(file, "export default function Page() { return null; }\n", { flag: "wx" });
    created = true;
    await added;
    await waitForHydration(page);
    expect(await hasRoute()).toBe(true);

    const removed = nextDocument();
    await rm(file);
    created = false;
    await removed;
    await waitForHydration(page);
    expect(await hasRoute()).toBe(false);
  } finally {
    if (created) await rm(file, { force: true });
  }
});
