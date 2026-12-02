// https://github.com/cloudflare/vinext/issues/5040
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/dotenv-dev-restart");
const ENV_FILE = path.join(FIXTURE_DIR, ".env.development");

let server: ViteDevServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  fs.rmSync(ENV_FILE, { force: true });
  delete process.env.VITE_DEMO_LABEL;
});

function baseUrl(s: ViteDevServer): string {
  const url = s.resolvedUrls?.local[0];
  if (!url) throw new Error("server is not listening");
  return url.replace(/\/$/, "");
}

describe("vite dev restart after a .env change", () => {
  it("serves the new .env value after the server restarts", async () => {
    delete process.env.VITE_DEMO_LABEL;
    fs.writeFileSync(ENV_FILE, "VITE_DEMO_LABEL=first\n");

    ({ server } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
    const first = await (await fetch(`${baseUrl(server)}/`)).text();
    expect(first).toContain("label:<!-- -->first");

    fs.writeFileSync(ENV_FILE, "VITE_DEMO_LABEL=second\n");
    // What Vite does when it sees a .env file change.
    await server.restart();

    expect(server.config.env.VITE_DEMO_LABEL).toBe("second");
    expect(process.env.VITE_DEMO_LABEL).toBe("second");
    const second = await (await fetch(`${baseUrl(server)}/`)).text();
    expect(second).toContain("label:<!-- -->second");
  }, 60_000);
});
