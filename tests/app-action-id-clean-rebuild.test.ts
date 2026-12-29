// Ported from Next.js:
// test/production/app-dir/server-action-period-hash/server-action-period-hash.test.ts
// ("should have different manifest between two builds with period hash").
//
// Next salts Server Action ids with the build's encryption key
// (build/swc/options.ts `serverActions.hashSalt: serverReferenceHashSalt`,
// set from generateEncryptionKeyBase64 in build/webpack-config.ts; Turbopack
// passes project.encryption_key() in crates/next-api/src/app.rs). Without a
// cached key (a clean build) the key is new, so every action id changes, and a
// tab opened before the deploy calling its old id is answered with
// action-not-found (UnrecognizedActionError on the client) instead of running
// the action on the new deployment.
import type { Server } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-action-id-clean-rebuild");

function readAllJs(dir: string): string {
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out += readAllJs(full);
    else if (entry.name.endsWith(".js")) out += fs.readFileSync(full, "utf8");
  }
  return out;
}

/** The id the browser bundle sends for the `save` action. */
function clientActionId(root: string): string {
  const source = readAllJs(path.join(root, "dist", "client"));
  const match = /["'`]([^"'`]+#save)["'`]/.exec(source);
  if (!match) throw new Error("Missing the client's Server Action id for save");
  return match[1];
}

// A clean build: a fresh checkout, with no dist/ and no .vinext/ key cache.
async function cleanBuild(prefix: string): Promise<string> {
  const root = await createIsolatedFixture(FIXTURE, prefix);
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root })],
    logLevel: "silent",
  });
  await builder.buildApp();
  return root;
}

describe("Server Action ids across clean builds", () => {
  let before = "";
  let after = "";
  let server: Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "");
    vi.stubEnv("__VINEXT_SHARED_RSC_BUILD_IDENTITY", "");
    vi.stubEnv("__VINEXT_SHARED_RSC_COMPATIBILITY_ID", "");
    before = await cleanBuild("vinext-action-id-before-deploy-");
    after = await cleanBuild("vinext-action-id-after-deploy-");
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(after, "dist"),
      noCompression: true,
      silent: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 240_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    if (before) await removeIsolatedFixture(before);
    if (after) await removeIsolatedFixture(after);
  });

  async function callAction(actionId: string) {
    const store = globalThis as { __vinextActionIdCleanRebuildRuns?: number };
    store.__vinextActionIdCleanRebuildRuns = 0;

    const res = await fetch(`${baseUrl}/`, {
      method: "POST",
      headers: {
        accept: "text/x-component",
        "content-type": "text/plain;charset=UTF-8",
        "next-action": actionId,
        origin: baseUrl,
      },
      body: "[]",
    });
    await res.text();

    return {
      status: res.status,
      actionNotFound: res.headers.get("x-nextjs-action-not-found"),
      actionRuns: store.__vinextActionIdCleanRebuildRuns,
    };
  }

  it("refuses the previous build's action id instead of running it", async () => {
    const staleId = clientActionId(before);
    expect(await callAction(staleId), `old id ${staleId}, new id ${clientActionId(after)}`).toEqual(
      { status: 409, actionNotFound: "1", actionRuns: 0 },
    );
  });

  // The browser, SSR and RSC builds must agree on the salted id.
  it("runs the action under the id its own client bundle sends", async () => {
    expect(await callAction(clientActionId(after))).toEqual({
      status: 200,
      actionNotFound: null,
      actionRuns: 1,
    });
  });

  it("gives the action a new id", () => {
    expect(clientActionId(after)).not.toBe(clientActionId(before));
  });
});
