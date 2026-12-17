import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createServer } from "vite-plus";
import { expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import * as pages from "../packages/vinext/src/routing/pages-router.js";
import { createDevRouteRescan } from "../packages/vinext/src/routing/dev-route-rescan.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

// Behavior reference: https://github.com/vercel/next.js/blob/0de0a339b60e0ab872babb1efb1cfc8db0231f36/packages/next/src/server/lib/router-utils/serialize-and-coalesce.test.ts
it("publishes one fresh snapshot per burst, including events during a trailing scan", async () => {
  const firstGate = gate();
  const secondGate = gate();
  const gates = [firstGate, secondGate];
  const history: string[] = [];
  let route = "/first";
  const rescan = createDevRouteRescan(async () => {
    const snapshot = route;
    history.push(`read ${snapshot}`);
    await gates.shift()?.promise;
    history.push(`publish ${snapshot}`);
  });
  const first = rescan();
  route = "/removed";
  const second = rescan();
  expect(rescan()).toBe(second);
  route = "/restored";
  expect(history).toEqual(["read /first"]);
  firstGate.open();
  await first;
  const third = rescan();
  route = "/final";
  secondGate.open();
  await Promise.all([second, third]);
  expect(history).toEqual([
    "read /first",
    "publish /first",
    "read /restored",
    "publish /restored",
    "read /final",
    "publish /final",
  ]);
});

it("delivers failures to the right callers without stranding pending or later work", async () => {
  const blocked = gate();
  const asyncError = new Error("read failed");
  const syncError = new Error("publish failed");
  const scan = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(async () => {
      await blocked.promise;
      throw asyncError;
    })
    .mockImplementationOnce(() => {
      throw syncError;
    })
    .mockResolvedValueOnce(undefined);
  const rescan = createDevRouteRescan(scan);
  const first = rescan();
  const second = rescan();
  blocked.open();
  await Promise.all([
    expect(first).rejects.toBe(asyncError),
    expect(second).rejects.toBe(syncError),
  ]);
  await expect(rescan()).resolves.toBeUndefined();
  expect(scan).toHaveBeenCalledTimes(3);
});

it("publishes one hybrid route conflict after rapid removal and restoration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vinext-dev-rescan-"));
  const page = path.join(root, "pages/shared.tsx");
  const source = "export default function Page() { return null }";
  const release = gate();
  try {
    await mkdir(path.join(root, "app/shared"), { recursive: true });
    await mkdir(path.dirname(page));
    await writeFile(path.join(root, "app/shared/page.tsx"), source);
    const server = await createServer({
      root,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
      // Deliver structural events explicitly, independent of OS watcher batching.
      server: { watch: null },
    });
    try {
      const send = vi.spyOn(server.ws, "send");
      const conflict = expect.objectContaining({
        type: "error",
        err: expect.objectContaining({ message: expect.stringContaining("pages/shared.tsx") }),
      });
      await writeFile(page, source);
      server.watcher.emit("add", page);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(conflict));
      send.mockClear();

      const scanned = gate();
      const scan = pages.pagesRouter;
      vi.spyOn(pages, "pagesRouter").mockImplementationOnce(async (...args) => {
        const routes = await scan(...args);
        scanned.open();
        await release.promise;
        return routes;
      });
      await rm(page);
      server.watcher.emit("unlink", page);
      await scanned.promise;
      await writeFile(page, source);
      server.watcher.emit("add", page);
      await rm(page);
      server.watcher.emit("unlink", page);
      await writeFile(page, source);
      server.watcher.emit("add", page);
      release.open();

      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(conflict));
      await setImmediate(); // Let any redundant validations of the cached routes publish.
      expect(send).toHaveBeenCalledWith({ type: "full-reload" });
      const errors = send.mock.calls.filter(
        ([message]: readonly unknown[]) =>
          typeof message === "object" &&
          message !== null &&
          "type" in message &&
          message.type === "error",
      );
      expect(errors).toEqual([[conflict]]);
    } finally {
      release.open();
      vi.restoreAllMocks();
      await server.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
