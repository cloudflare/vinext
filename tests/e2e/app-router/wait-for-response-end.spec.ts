import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page, type Request, type Response } from "@playwright/test";
import { waitForResponseEnd } from "../helpers";

// waitForResponseEnd must accept only Chromium's false net::ERR_ABORTED on a
// body the page received whole, and reject every response that really failed.
const chunk = "x".repeat(1000);
const server = createServer((req, res) => {
  if (req.url === "/") {
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><title>waitForResponseEnd</title>");
  } else if (req.url === "/cut-short") {
    res.write(chunk.repeat(5));
    setTimeout(() => res.socket?.destroy(), 50);
  } else if (req.url === "/endless") {
    res.write(chunk.repeat(5));
    const interval = setInterval(() => res.write(chunk), 50);
    req.on("close", () => clearInterval(interval));
  } else {
    res.write(chunk.repeat(50));
    setTimeout(() => res.end(chunk.repeat(50)), 20);
  }
});
let origin = "";

test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function fetchFromPage(
  page: Page,
  path: string,
  readUntil: "end" | "abort" | "cancel" = "end",
): Promise<Response> {
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === path);
  await page.evaluate(
    async ({ path, readUntil }) => {
      const controller = new AbortController();
      const reader = (await fetch(path, { signal: controller.signal })).body!.getReader();
      try {
        await reader.read();
        if (readUntil === "abort") {
          controller.abort();
        } else if (readUntil === "cancel") {
          await reader.cancel();
        } else {
          while (!(await reader.read()).done);
        }
      } catch {
        // A body cut short rejects the read; the helper must report it.
      }
    },
    { path, readUntil },
  );
  return response;
}

// Chromium's false abort can't be produced on demand, so present a response
// the page did receive whole the way Chromium reports one: failed with
// net::ERR_ABORTED, with finished() never settling.
function asFalselyAborted(response: Response): Response {
  const request: Request = Object.create(response.request(), {
    failure: { value: () => ({ errorText: "net::ERR_ABORTED" }) },
  });
  return Object.create(response, {
    request: { value: () => request },
    finished: { value: () => new Promise(() => {}) },
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto(`${origin}/`);
});

test("settles on a response that finished", async ({ page }) => {
  await waitForResponseEnd(page, await fetchFromPage(page, "/complete"));
});

test("accepts Chromium's false abort of a body the page received whole", async ({ page }) => {
  await waitForResponseEnd(page, asFalselyAborted(await fetchFromPage(page, "/complete")));
});

test("rejects a body the server cut short", async ({ page }) => {
  await expect(waitForResponseEnd(page, await fetchFromPage(page, "/cut-short"))).rejects.toThrow(
    /\/cut-short failed \(net::ERR_INCOMPLETE_CHUNKED_ENCODING\)/,
  );
});

test("rejects a response the page aborted", async ({ page }) => {
  await expect(
    waitForResponseEnd(page, await fetchFromPage(page, "/endless", "abort")),
  ).rejects.toThrow(/\/endless failed \(net::ERR_ABORTED\) before the page received its body/);
});

test("rejects a response the page cancelled", async ({ page }) => {
  await expect(
    waitForResponseEnd(page, await fetchFromPage(page, "/endless", "cancel")),
  ).rejects.toThrow(/\/endless failed \(net::ERR_ABORTED\) before the page received its body/);
});

test("rejects a false abort with no timing entry of its own", async ({ page }) => {
  // An earlier request to the same URL got an entry; then the buffer fills, so
  // the next request to it gets none and must not borrow the earlier one.
  await fetchFromPage(page, "/complete");
  await page.evaluate(async () => {
    performance.setResourceTimingBufferSize(performance.getEntriesByType("resource").length);
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  const response = asFalselyAborted(await fetchFromPage(page, "/complete"));
  await expect(waitForResponseEnd(page, response)).rejects.toThrow(
    /\/complete failed \(net::ERR_ABORTED\) before the page received its body/,
  );
});
