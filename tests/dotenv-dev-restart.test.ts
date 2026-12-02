// https://github.com/cloudflare/vinext/issues/5040
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/dotenv-dev-restart");
const ENV_FILE = path.join(FIXTURE_DIR, ".env.development");
// .env files are gitignored, so the tests write them, and this directory.
const OTHER_ENV_DIR = path.join(FIXTURE_DIR, "other-env");

let server: ViteDevServer | undefined;
let otherServer: ViteDevServer | undefined;

afterEach(async () => {
  await server?.close();
  await otherServer?.close();
  server = undefined;
  otherServer = undefined;
  fs.rmSync(ENV_FILE, { force: true });
  fs.rmSync(OTHER_ENV_DIR, { recursive: true, force: true });
  delete process.env.VITE_DEMO_LABEL;
  delete process.env.VITE_DEMO_FIRST_ONLY;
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

  it("replaces the old envDir's values when a restart changes envDir", async () => {
    delete process.env.VITE_DEMO_LABEL;
    delete process.env.VITE_DEMO_FIRST_ONLY;
    fs.writeFileSync(ENV_FILE, "VITE_DEMO_LABEL=first\nVITE_DEMO_FIRST_ONLY=first\n");
    fs.mkdirSync(OTHER_ENV_DIR, { recursive: true });
    fs.writeFileSync(path.join(OTHER_ENV_DIR, ".env.development"), "VITE_DEMO_LABEL=second\n");

    ({ server } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
    expect(process.env.VITE_DEMO_LABEL).toBe("first");

    // What Vite does when vite.config changes its envDir.
    server.config.inlineConfig.envDir = "other-env";
    await server.restart();

    expect(server.config.env.VITE_DEMO_LABEL).toBe("second");
    expect(process.env.VITE_DEMO_LABEL).toBe("second");
    expect(process.env.VITE_DEMO_FIRST_ONLY).toBeUndefined();
    const second = await (await fetch(`${baseUrl(server)}/`)).text();
    expect(second).toContain("label:<!-- -->second");

    server.config.inlineConfig.envDir = false;
    await server.restart();

    expect(process.env.VITE_DEMO_LABEL).toBeUndefined();
  }, 60_000);

  it("keeps an envDir's values while another project's server still uses it", async () => {
    delete process.env.VITE_DEMO_LABEL;
    fs.mkdirSync(OTHER_ENV_DIR, { recursive: true });
    fs.writeFileSync(path.join(OTHER_ENV_DIR, ".env.development"), "VITE_DEMO_LABEL=shared\n");

    ({ server } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
    server.config.inlineConfig.envDir = "other-env";
    await server.restart();
    expect(process.env.VITE_DEMO_LABEL).toBe("shared");

    // A second project, rooted at the shared envDir, in the same process.
    ({ server: otherServer } = await startFixtureServer(OTHER_ENV_DIR, { appDir: null }));

    server.config.inlineConfig.envDir = false;
    await server.restart();

    expect(process.env.VITE_DEMO_LABEL).toBe("shared");
  }, 60_000);

  it("drops a shared envDir's values once the other project's server closes", async () => {
    delete process.env.VITE_DEMO_LABEL;
    fs.mkdirSync(OTHER_ENV_DIR, { recursive: true });
    fs.writeFileSync(path.join(OTHER_ENV_DIR, ".env.development"), "VITE_DEMO_LABEL=shared\n");

    ({ server } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
    server.config.inlineConfig.envDir = "other-env";
    await server.restart();
    ({ server: otherServer } = await startFixtureServer(OTHER_ENV_DIR, { appDir: null }));
    expect(process.env.VITE_DEMO_LABEL).toBe("shared");

    await otherServer.close();
    otherServer = undefined;
    fs.writeFileSync(ENV_FILE, "VITE_DEMO_LABEL=root\n");
    delete server.config.inlineConfig.envDir;
    await server.restart();

    expect(process.env.VITE_DEMO_LABEL).toBe("root");
  }, 60_000);
});
