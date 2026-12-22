/**
 * Ported from Next.js: test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/scss/npm-import-bad/npm-import-bad.test.ts
 *
 * A stylesheet that `@import`s a package path that doesn't resolve fails the
 * build, and Next.js reports it as `Module not found: Can't resolve '<spec>'`
 * (Turbopack: turbopack-core/src/issue/resolve.rs; webpack: css-loader). In
 * dev, Next.js shows the same message in its error overlay.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createBuilder, type Plugin, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-scss-npm-import-bad");
// A helper of the user's own, bundled at a `dist/node/chunks/` path like Vite's,
// with functions named like Vite's `@import` readers. Loaded with Node's own
// require, so its frames name the file where it is.
const userHelper = createRequire(import.meta.url)(
  path.join(FIXTURE, "plugin-helper/dist/node/chunks/index.js"),
) as { read(file: string): string };
const APP_FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-css-import-bad");
const tempDirs: string[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(tempDirs.splice(0).map(removeIsolatedFixture));
});

async function isolatedFixture(fixture = FIXTURE): Promise<string> {
  const root = await createIsolatedFixture(fixture, "vinext-scss-npm-import-bad-");
  tempDirs.push(root);
  return root;
}

describe("CSS Import from node_modules", () => {
  it("should fail the build", async () => {
    const root = await isolatedFixture();

    let error: unknown;
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    const message = String((error as Error).message);
    expect(message).toMatch(/Can't resolve '[^']*?nprogress[^']*?'/);
    expect(message).toMatch(/Build failed|Build error occurred/);
    expect(message).toContain("Module not found: Can't resolve 'nprogress/nprogress.css'");
    // Names the importing stylesheet, without postcss's missing position.
    expect(message).toContain(`[plugin vite:css] ${path.join(root, "styles/global.scss")}\n`);
    expect(message).not.toContain("ENOENT");
  }, 120_000);

  describe("dev", () => {
    async function startDevServer(): Promise<{ server: ViteDevServer; baseUrl: string }> {
      const root = await isolatedFixture();
      const result = await startFixtureServer(root);
      servers.push(result.server);
      return result;
    }

    it.each([
      "styles/global.scss",
      "styles/plain.css",
      "styles/indented.sass",
      // A comment between `@import` and an uppercase `URL(...)`.
      "styles/import-syntax.css",
      // The missing import is in styles/plain.css, which this file `@import`s.
      "styles/nested.css",
    ])(
      "sends Next's message to the error overlay for %s",
      async (file) => {
        const { server, baseUrl } = await startDevServer();
        const send = vi.spyOn(server.environments.client.hot, "send");

        const res = await fetch(`${baseUrl}/${file}`);
        expect(res.status).toBe(500);

        const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
        const overlay = payloads.find(isErrorPayload);
        expect(overlay?.err.message).toBe(
          "Module not found: Can't resolve 'nprogress/nprogress.css'\n\n" +
            "https://nextjs.org/docs/messages/module-not-found",
        );
        expect(overlay?.err.id).toBe(path.join(server.config.root, file));
        expect(overlay?.err.plugin).toBe("vite:css");
      },
      60_000,
    );

    // Vite's alias plugin rewrites the specifier to an absolute path even when
    // nothing is there, and postcss-import then fails to read that path.
    // Next.js names the request as written (`@styles/missing.css`), which the
    // error no longer carries, so it keeps Vite's message.
    it("keeps Vite's ENOENT for an aliased import whose target is missing", async () => {
      const root = await isolatedFixture();
      const { server, baseUrl } = await startFixtureServer(root, {
        resolve: { alias: { "@styles": path.join(root, "styles") } },
      });
      servers.push(server);
      const send = vi.spyOn(server.environments.client.hot, "send");

      const res = await fetch(`${baseUrl}/styles/aliased.css`);
      expect(res.status).toBe(500);

      const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
      const overlay = payloads.find(isErrorPayload);
      expect(overlay?.err.message).toContain(
        `ENOENT: no such file or directory, open '${path.join(root, "styles/missing.css")}'`,
      );
      expect(overlay?.err.message).not.toContain("Module not found");
      expect(overlay?.err.id).toBe(path.join(server.config.root, "styles/aliased.css"));
    }, 60_000);

    // The alias target runs through the file styles/ENOENT.css, so the read
    // fails with ENOTDIR on a path that contains "ENOENT": not a missing file.
    it("keeps a read failure other than ENOENT as it is", async () => {
      const root = await isolatedFixture();
      const { server, baseUrl } = await startFixtureServer(root, {
        resolve: { alias: { "@styles": path.join(root, "styles") } },
      });
      servers.push(server);
      const send = vi.spyOn(server.environments.client.hot, "send");

      const res = await fetch(`${baseUrl}/styles/not-a-directory.css`);
      expect(res.status).toBe(500);

      const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
      const overlay = payloads.find(isErrorPayload);
      expect(overlay?.err.message).toContain(
        `ENOTDIR: not a directory, open '${path.join(root, "styles/ENOENT.css/missing.css")}'`,
      );
      expect(overlay?.err.message).not.toContain("Module not found");
    }, 60_000);

    // The stylesheet `@import`s `plugin-input.css` (which resolves), and has
    // the same text in a comment and a string, but the failed read is the
    // plugin's own, in a helper named and placed like Vite's postcss-import
    // loader (`load` in `dist/node/chunks/`).
    it("keeps a PostCSS plugin's own ENOENT as it is", async () => {
      const { server, baseUrl } = await startDevServer();
      const send = vi.spyOn(server.environments.client.hot, "send");

      const res = await fetch(`${baseUrl}/styles/plugin-read.css`);
      expect(res.status).toBe(500);

      const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
      const overlay = payloads.find(isErrorPayload);
      expect(overlay?.err.message).toContain(
        "ENOENT: no such file or directory, open 'plugin-input.css'",
      );
      expect(overlay?.err.message).not.toContain("Module not found");
    }, 60_000);

    // postcss-import is loading styles/partial.scss when the callback's read
    // fails, but the failed read is the callback's, not the import.
    it("keeps a Sass additionalData callback's ENOENT in an imported .scss as it is", async () => {
      const root = await isolatedFixture();
      const { server, baseUrl } = await startFixtureServer(root, {
        nextConfig: sassAdditionalDataReadingMissingFile,
      });
      servers.push(server);

      const message = await overlayMessageFor(server, baseUrl, "styles/sass-import.css");
      expect(message).toContain("ENOENT: no such file or directory, open 'additional-data.scss'");
      expect(message).not.toContain("Module not found");
    }, 60_000);

    it("logs Next's message when the page's stylesheet fails to load", async () => {
      const { baseUrl } = await startDevServer();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await fetch(`${baseUrl}/`);
      expect(res.status).toBe(500);

      const logged = consoleError.mock.calls.flat().filter((arg) => arg instanceof Error);
      expect(logged.map((error) => error.message)).toContain(
        "Module not found: Can't resolve 'nprogress/nprogress.css'\n\n" +
          "https://nextjs.org/docs/messages/module-not-found",
      );
      expect(logged.map((error) => error.message).join("\n")).not.toContain("ENOENT");
    }, 60_000);
  });
});

// `experimental.useLightningcss` switches Vite's CSS transformer to Lightning
// CSS, which bundles `@import`s itself instead of through postcss-import.
describe("CSS Import from node_modules (experimental.useLightningcss)", () => {
  const nextConfig = { experimental: { useLightningcss: true } };

  it("should fail the build", async () => {
    const root = await isolatedFixture();

    let error: unknown;
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root, nextConfig })],
        logLevel: "silent",
      });
      await builder.buildApp();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    const message = String((error as Error).message);
    expect(message).toMatch(/Build failed|Build error occurred/);
    expect(message).toContain("Module not found: Can't resolve 'nprogress/nprogress.css'");
    // Lightning CSS gives the error a position, which Vite keeps.
    expect(message).toContain(`[plugin vite:css] ${path.join(root, "styles/global.scss")}:`);
    expect(message).not.toContain("ENOENT");
  }, 120_000);

  it.each([
    ["styles/global.scss", "styles/global.scss"],
    ["styles/plain.css", "styles/plain.css"],
    ["styles/indented.sass", "styles/indented.sass"],
    // Vite names the stylesheet Lightning CSS's error position is in: the one
    // with the unresolvable `@import`.
    ["styles/nested.css", "styles/plain.css"],
  ])(
    "sends Next's message to the error overlay for %s",
    async (file, importer) => {
      const root = await isolatedFixture();
      const { server, baseUrl } = await startFixtureServer(root, { nextConfig });
      servers.push(server);
      const send = vi.spyOn(server.environments.client.hot, "send");

      const res = await fetch(`${baseUrl}/${file}`);
      expect(res.status).toBe(500);

      const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
      const overlay = payloads.find(isErrorPayload);
      expect(overlay?.err.message).toBe(
        "Module not found: Can't resolve 'nprogress/nprogress.css'\n\n" +
          "https://nextjs.org/docs/messages/module-not-found",
      );
      expect(overlay?.err.id).toBe(path.join(server.config.root, importer));
      expect(overlay?.err.plugin).toBe("vite:css");
    },
    60_000,
  );

  it("keeps a read failure other than ENOENT as it is", async () => {
    const root = await isolatedFixture();
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig,
      resolve: { alias: { "@styles": path.join(root, "styles") } },
    });
    servers.push(server);
    const send = vi.spyOn(server.environments.client.hot, "send");

    const res = await fetch(`${baseUrl}/styles/not-a-directory.css`);
    expect(res.status).toBe(500);

    const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
    const overlay = payloads.find(isErrorPayload);
    expect(overlay?.err.message).toContain(
      `ENOTDIR: not a directory, open '${path.join(root, "styles/ENOENT.css/missing.css")}'`,
    );
    expect(overlay?.err.message).not.toContain("Module not found");
  }, 60_000);

  // Lightning CSS's read hook is loading styles/partial.scss when the
  // callback's read fails, but the failed read is the callback's.
  it("keeps a Sass additionalData callback's ENOENT in an imported .scss as it is", async () => {
    const root = await isolatedFixture();
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig: { ...nextConfig, ...sassAdditionalDataReadingMissingFile },
    });
    servers.push(server);

    const message = await overlayMessageFor(server, baseUrl, "styles/sass-import.css");
    expect(message).toContain("ENOENT: no such file or directory, open 'additional-data.scss'");
    expect(message).not.toContain("Module not found");
  }, 60_000);

  // Vite passes `css.lightningcss` to Lightning CSS's bundler and prefixes
  // whatever it throws with `[lightningcss]`, a visitor's own error included.
  // styles/plugin-input.css has no `@import`. The visitor reads through a
  // helper named and placed like Vite's Lightning CSS reader (`read` in
  // `dist/node/chunks/`).
  it("keeps a Lightning CSS visitor's ENOENT as it is", async () => {
    const root = await isolatedFixture();
    const visitorReadingMissingFile: Plugin = {
      name: "test:lightningcss-visitor-reads-missing-file",
      config: () => ({
        css: {
          lightningcss: {
            visitor: {
              StyleSheet() {
                userHelper.read("visitor-input.css");
              },
            },
          },
        },
      }),
    };
    const { server, baseUrl } = await startFixtureServer(root, {
      nextConfig,
      prependPlugins: [visitorReadingMissingFile],
    });
    servers.push(server);

    const message = await overlayMessageFor(server, baseUrl, "styles/plugin-input.css");
    expect(message).toContain("ENOENT: no such file or directory, open 'visitor-input.css'");
    expect(message).not.toContain("Module not found");
  }, 60_000);

  it("logs Next's message when the page's stylesheet fails to load", async () => {
    const root = await isolatedFixture();
    const { server, baseUrl } = await startFixtureServer(root, { nextConfig });
    servers.push(server);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(500);

    const logged = consoleError.mock.calls.flat().filter((arg) => arg instanceof Error);
    expect(logged.map((error) => error.message)).toContain(
      "Module not found: Can't resolve 'nprogress/nprogress.css'\n\n" +
        "https://nextjs.org/docs/messages/module-not-found",
    );
    expect(logged.map((error) => error.message).join("\n")).not.toContain("ENOENT");
  }, 60_000);
});

// The root layout's app/global.css `@import`s app/base.css, which has the
// unresolvable `@import`.
describe("CSS Import from node_modules (App Router, nested @import)", () => {
  it("should fail the build", async () => {
    const root = await isolatedFixture(APP_FIXTURE);

    let error: unknown;
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    const message = String((error as Error).message);
    expect(message).toContain("Module not found: Can't resolve 'nprogress/nprogress.css'");
    expect(message).not.toContain("ENOENT");
  }, 120_000);

  it("sends Next's message to the error overlay for a page request", async () => {
    const root = await isolatedFixture(APP_FIXTURE);
    const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
    servers.push(server);
    const send = vi.spyOn(server.environments.client.hot, "send");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(500);

    const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
    const overlay = payloads.find(isErrorPayload);
    expect(overlay?.err.message).toBe(
      "Module not found: Can't resolve 'nprogress/nprogress.css'\n\n" +
        "https://nextjs.org/docs/messages/module-not-found",
    );
  }, 60_000);
});

// next.config `sassOptions.additionalData`, which Vite calls when it
// preprocesses an imported .scss file, reading a file that doesn't exist in the
// working directory.
const sassAdditionalDataReadingMissingFile = {
  sassOptions: {
    additionalData: (source: string) => `${readFileSync("additional-data.scss", "utf-8")}${source}`,
  },
};

async function overlayMessageFor(
  server: ViteDevServer,
  baseUrl: string,
  file: string,
): Promise<string | undefined> {
  const send = vi.spyOn(server.environments.client.hot, "send");
  const res = await fetch(`${baseUrl}/${file}`);
  expect(res.status).toBe(500);
  const payloads: unknown[] = send.mock.calls.map((call) => call[0]);
  return payloads.find(isErrorPayload)?.err.message;
}

function isErrorPayload(
  payload: unknown,
): payload is { type: "error"; err: { message: string; id?: string; plugin?: string } } {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { type?: unknown }).type === "error"
  );
}
