// A "vinext:data" entry outlives a deploy: its key carries no build, but its
// revalidator replays the page invocation of the build that wrote it. The App
// and Pages response stages refuse another build's invocation with a 409, so
// the replay can't rewrite the entry. It must not throw: the Store would keep
// the entry stale and start the same failing refresh on every read.
import { expect, test, vi } from "vite-plus/test";

import type { RevalidationInput } from "@cloudflare/workers-response-store";

const CURRENT_BUILD_ID = "build-B";
const stageCalls: { buildId: unknown; status: number }[] = [];

// Mirrors the build check at the top of the App response stage's
// handleResponseStage: a replay carrying another build's id gets the 409.
vi.mock("vinext/server/response-stage", () => ({
  loadVinextResponseStage: async () => ({
    async handleResponseStage(_request: Request, _env: unknown, _ctx: unknown, props: unknown) {
      const buildId = (props as { buildId?: unknown }).buildId ?? null;
      if (buildId !== CURRENT_BUILD_ID) {
        stageCalls.push({ buildId, status: 409 });
        return new Response("Incompatible vinext App response stage", { status: 409 });
      }
      stageCalls.push({ buildId, status: 200 });
      return new Response("ok");
    },
  }),
}));
vi.mock("vinext/server/request-stage", () => ({
  loadVinextRequestStage: async () => ({ handleRequestStage: async () => new Response("ok") }),
}));

const { createVinextResponseStoreOptions } =
  await import("../src/cache/response-store-adapter.worker");

const ctx = { passThroughOnException() {}, waitUntil() {} };

function dataReplay(buildId: string): RevalidationInput {
  // What the data handler stores as the revalidator of an unstable_cache entry
  // filled by a page render: [key, serialized invocation].
  const invocation = {
    props: { kind: "app-page", buildId, requestOrigin: "https://app.test" },
    request: { headers: [], method: "GET", url: "https://app.test/page" },
  };
  return {
    request: new Request("https://runtime-cache.invalid/__vinext_data/abc"),
    id: "vinext:data",
    args: ["unstable_cache-key", JSON.stringify(invocation)],
    reason: "swr",
  } as RevalidationInput;
}

test("replaces a data entry whose page replay belongs to a previous build with an expired one", async () => {
  stageCalls.length = 0;
  const options = createVinextResponseStoreOptions();

  const response = await options.regenerate(dataReplay("build-A"), { env: {}, ctx } as never);

  expect(stageCalls).toEqual([{ buildId: "build-A", status: 409 }]);
  expect(response.status).toBe(200);
  // Expired as soon as the Store publishes it, and the data handler stores its
  // replayed entries with `expiryBehavior: "miss"`: the next read misses and
  // recomputes the value under the current build.
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ value: null });
});

test("still fails a current-build replay that did not rewrite its data key", async () => {
  stageCalls.length = 0;
  const options = createVinextResponseStoreOptions();

  await expect(
    options.regenerate(dataReplay(CURRENT_BUILD_ID), { env: {}, ctx } as never),
  ).rejects.toThrow(
    "vinext response-store regeneration did not rewrite data key unstable_cache-key",
  );
  expect(stageCalls).toEqual([{ buildId: CURRENT_BUILD_ID, status: 200 }]);
});
