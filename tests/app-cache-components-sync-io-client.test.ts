/**
 * Under `cacheComponents`, a Client Component that reads the current time
 * while the page is prerendered aborts that part of the client prerender:
 * Next.js stores the surrounding Suspense fallback in the static HTML, the
 * document is still complete, and the browser renders the component.
 *
 * Ported from Next.js: "should not resume when client components are dynamic
 * but the RSC render was static"
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-sync-io-client",
);
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

it("leaves a Client Component that reads the time out of the prerendered HTML", async () => {
  const root = await createIsolatedFixture(
    FIXTURE_DIR,
    "vinext-cc-sync-io-client-",
    undefined,
    NODE_MODULES_DIR,
  );
  try {
    await execFileAsync(process.execPath, [CLI_PATH, "build"], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const files = fs.readdirSync(root, { recursive: true }).map(String);
    const htmlFile = files.find((file) =>
      file.endsWith(path.join("cases", "static-rsc-dynamic-client.html")),
    );
    expect(htmlFile, files.filter((file) => file.endsWith(".html")).join("\n")).toBeDefined();
    const html = fs.readFileSync(path.join(root, htmlFile!), "utf8");

    // The document is complete and the static parts are prerendered.
    expect(html).toContain("</body></html>");
    expect(html).toContain('<div id="layout">layout</div>');
    expect(html).toContain('<div id="page">static page</div>');
    // The time read aborts the Client Component to its Suspense fallback.
    expect(html).toContain('<span id="time-loading">Loading...</span>');
    expect(html).not.toContain('id="time"');
    // The boundary is marked for the browser to render when it hydrates, as a
    // bailout to client rendering, which the browser doesn't report.
    expect(html).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
  } finally {
    removeIsolatedFixtureSync(root);
  }
}, 120_000);
