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

function readPrerenderedHtml(root: string, files: string[], route: string): string {
  const htmlFile = files.find((file) => file.endsWith(path.join("cases", `${route}.html`)));
  expect(htmlFile, files.filter((file) => file.endsWith(".html")).join("\n")).toBeDefined();
  return fs.readFileSync(path.join(root, htmlFile!), "utf8");
}

it("leaves a Client Component that reads the time or waits on io() out of the prerendered HTML", async () => {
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

    const html = readPrerenderedHtml(root, files, "static-rsc-dynamic-client");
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

    // A time read through a reference the module captured when it loaded
    // aborts the same way.
    const capturedHtml = readPrerenderedHtml(root, files, "captured-time");
    expect(capturedHtml).toContain("</body></html>");
    expect(capturedHtml).toContain('<div id="page">static page</div>');
    expect(capturedHtml).toContain('<span id="time-loading">Loading...</span>');
    expect(capturedHtml).not.toContain('id="time"');
    expect(capturedHtml).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // io() never resolves in a prerender: the client prerender ends in the
    // task after its Flight payload completes, and the browser renders it.
    const ioHtml = readPrerenderedHtml(root, files, "client-io");
    expect(ioHtml).toContain("</body></html>");
    expect(ioHtml).toContain('<div id="page">static page</div>');
    expect(ioHtml).toContain('<span id="io-loading">Loading...</span>');
    expect(ioHtml).not.toContain('id="after-io"');
    expect(ioHtml).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // A Client Component whose module evaluates asynchronously still renders
    // into the HTML.
    const asyncModuleHtml = readPrerenderedHtml(root, files, "async-module");
    expect(asyncModuleHtml).toContain('<div id="async-module">async module</div>');
    expect(asyncModuleHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
    // Its module is loaded only as the render names it, and its script hints
    // still carry the app's crossOrigin, not plugin-rsc's anonymous default.
    const modulePreloads = asyncModuleHtml.match(/<link rel="modulepreload"[^>]*>/g) ?? [];
    expect(modulePreloads.length).toBeGreaterThan(0);
    for (const link of modulePreloads) expect(link).toContain('crossorigin="use-credentials"');

    // A next/dynamic() module that only the payload's last chunk renders
    // still loads into the HTML.
    const dynamicHtml = readPrerenderedHtml(root, files, "dynamic-import");
    expect(dynamicHtml).toContain('<div id="lazy">lazy content: <!-- -->lazy label</div>');
    expect(dynamicHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
    // So does one whose module takes longer than that to evaluate, and the
    // next/dynamic() module it loads once it renders.
    const slowDynamicHtml = readPrerenderedHtml(root, files, "slow-dynamic-import");
    expect(slowDynamicHtml).toContain('<div id="slow-lazy">slow lazy content</div>');
    expect(slowDynamicHtml).toContain('<div id="slow-inner">slow inner content</div>');
    expect(slowDynamicHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // A Client Component the route imports but doesn't render isn't waited
    // for, even though its module never finishes evaluating.
    const unusedHtml = readPrerenderedHtml(root, files, "unused-async-module");
    expect(unusedHtml).toContain('<div id="page">static page</div>');
    expect(unusedHtml).not.toContain('id="hang"');
    // Nor is an import such a module starts at its top level.
    const unusedImportHtml = readPrerenderedHtml(root, files, "unused-async-import");
    expect(unusedImportHtml).toContain('<div id="page">static page</div>');
    expect(unusedImportHtml).not.toContain('id="importer"');
    expect(unusedImportHtml).toContain('<div id="late">late label</div>');
    // Nor is one whose module evaluates synchronously loaded, so the import
    // its module would start doesn't keep the prerender from ending what
    // waits on io(), but its stylesheet is linked.
    const unusedSyncHtml = readPrerenderedHtml(root, files, "unused-sync-import");
    expect(unusedSyncHtml).toContain("</body></html>");
    expect(unusedSyncHtml).toContain('<div id="page">static page</div>');
    expect(unusedSyncHtml).not.toContain('id="starter"');
    expect(unusedSyncHtml).toContain('<span id="io-loading">Loading...</span>');
    expect(unusedSyncHtml).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
    expect(unusedSyncHtml).toMatch(/<link rel="stylesheet" href="[^"]+\.css"/);

    // A time read at the top level of an asynchronously evaluating Client
    // Component module runs as it loads, not in the render.
    const asyncTimeHtml = readPrerenderedHtml(root, files, "async-module-time");
    expect(asyncTimeHtml).toContain('<div id="loaded-at">loaded</div>');
    expect(asyncTimeHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // So is an import a Client Component's module starts as it loads.
    const cachedImportHtml = readPrerenderedHtml(root, files, "cached-import");
    expect(cachedImportHtml).toContain('<div id="cached-import">cached import content</div>');
    expect(cachedImportHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // A module loaded through an import.meta.glob() loader is waited for.
    const globHtml = readPrerenderedHtml(root, files, "glob-lazy");
    expect(globHtml).toContain('<div id="glob-slow">glob slow content</div>');
    expect(globHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // A next/dynamic() whose loader is declared apart from the call, and a
    // React.lazy(), have their slow modules waited for too.
    const boundHtml = readPrerenderedHtml(root, files, "dynamic-loader-binding");
    expect(boundHtml).toContain('<div id="bound-slow">bound slow content</div>');
    expect(boundHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
    const reactLazyHtml = readPrerenderedHtml(root, files, "react-lazy");
    expect(reactLazyHtml).toContain('<div id="react-lazy-slow">react lazy content</div>');
    expect(reactLazyHtml).not.toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');

    // A next/dynamic() loader that waits on io() before its import never
    // loads: only the import is waited for, so the prerender still ends and
    // the browser renders it.
    const ioDynamicHtml = readPrerenderedHtml(root, files, "io-dynamic-import");
    expect(ioDynamicHtml).toContain("</body></html>");
    expect(ioDynamicHtml).toContain('<div id="page">static page</div>');
    expect(ioDynamicHtml).toContain('<span id="lazy-io-loading">Loading...</span>');
    expect(ioDynamicHtml).not.toContain('id="lazy-after-io"');
    expect(ioDynamicHtml).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
  } finally {
    removeIsolatedFixtureSync(root);
  }
}, 120_000);

it("loads client references on demand in a client prerender without a route plan (rsc: false)", async () => {
  // Without a plan, a request render (the 404 page's, say) still loads every
  // client reference first, so the cases whose referenced modules never
  // finish evaluating are left out.
  const neverLoading = ["unused-async-module", "unused-async-import"].map((name) =>
    path.join(FIXTURE_DIR, "app", "cases", name),
  );
  const root = await createIsolatedFixture(
    FIXTURE_DIR,
    "vinext-cc-sync-io-client-rsc-false-",
    (src) => !neverLoading.some((dir) => src === dir || src.startsWith(dir + path.sep)),
    NODE_MODULES_DIR,
  );
  try {
    await execFileAsync(
      process.execPath,
      [CLI_PATH, "build", "--config", "vite.rsc-false.config.ts"],
      {
        cwd: root,
        env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const files = fs.readdirSync(root, { recursive: true }).map(String);

    // The time read still aborts the Client Component to its fallback.
    const html = readPrerenderedHtml(root, files, "static-rsc-dynamic-client");
    expect(html).toContain("</body></html>");
    expect(html).toContain('<span id="time-loading">Loading...</span>');
    expect(html).not.toContain('id="time"');

    // A Client Component the route imports but doesn't render isn't loaded,
    // so the import its synchronous module would start doesn't keep the
    // prerender from ending what waits on io().
    const unusedSyncHtml = readPrerenderedHtml(root, files, "unused-sync-import");
    expect(unusedSyncHtml).toContain("</body></html>");
    expect(unusedSyncHtml).toContain('<div id="page">static page</div>');
    expect(unusedSyncHtml).not.toContain('id="starter"');
    expect(unusedSyncHtml).toContain('<span id="io-loading">Loading...</span>');
    expect(unusedSyncHtml).toContain('"BAILOUT_TO_CLIENT_SIDE_RENDERING"');
  } finally {
    removeIsolatedFixtureSync(root);
  }
}, 120_000);
