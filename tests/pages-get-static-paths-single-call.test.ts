// `next build` calls a dynamic SSG page's getStaticPaths once per page
// (packages/next/src/build/utils.ts isPageStatic -> buildPagesStaticPaths) and
// its export worker prerenders the paths it returned without calling it again.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type PluginOption } from "vite-plus";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

const previousLog = process.env.VINEXT_GSP_CALL_LOG;
afterEach(() => {
  if (previousLog === undefined) delete process.env.VINEXT_GSP_CALL_LOG;
  else process.env.VINEXT_GSP_CALL_LOG = previousLog;
});

// `long/[...parts]`'s path: about 3 KB of URL, so its render request fits
// Node's 16 KB header limit unless naming the page repeats every param.
const LONG_PATH = "/long" + "/a".repeat(1600);

type Case = {
  name: string;
  fixture: string;
  hybrid: boolean;
  pages: string[];
  /** Pages whose getStaticPaths calls aren't counted. */
  uncounted?: string[];
  /** Listed paths the build leaves to runtime, so they aren't rendered. */
  unrendered: string[];
  paths: string[];
  /** Exported HTML files (`output: "export"`), each holding a rendered page. */
  exported?: string[];
  /** Built as a Cloudflare Worker, whose request and response stages render. */
  cloudflare?: boolean;
};

describe.each<Case>([
  {
    name: "Pages Router",
    fixture: "pages-get-static-paths-single-call",
    hybrid: false,
    // Optional catch-all roots listed as a string path, `slug: []` and
    // `slug: null`: the root renders with no slug param.
    // `next.config.mjs` rewrites the listed `/rewrite-before/a` (beforeFiles)
    // and `/rewrite-after/a` (afterFiles) to `/rewrite-to/a`. The build leaves
    // a rewritten path to runtime, and its render must not call the
    // destination's getStaticPaths again.
    // `/chain/rest-listed`, listed by `chain/[...rest]`, matches the
    // `fallback: false` `chain/[slug]` first, which must not call its
    // getStaticPaths for it. Like `next build`, the build stores it as
    // `chain/[...rest]`'s render.
    // `invalid/[[...slug]]` lists an entry without its `slug` key, which the
    // build must not treat as listed, so `/invalid` isn't rendered. Next.js
    // fails the build on that entry (build/static-paths/pages.ts), so its
    // getStaticPaths calls aren't counted here (`uncounted`).
    // `long/[...parts]` lists a path of 1,600 segments, which must render.
    uncounted: ["invalid"],
    pages: [
      "chain-slug",
      "chain-rest",
      "long",
      "posts",
      "root-string",
      "root-empty",
      "root-null",
      "rewrite-before",
      "rewrite-after",
      "rewrite-to",
    ],
    unrendered: ["/rewrite-before/a", "/rewrite-after/a", "/invalid"],
    paths: [
      "/chain/slug-listed",
      "/chain/rest-listed",
      LONG_PATH,
      "/rewrite-to/a",
      "/posts/a",
      "/posts/b",
      "/root-string",
      "/root-string/x",
      "/root-empty",
      "/root-empty/x",
      "/root-null",
      "/root-null/x",
    ],
  },
  {
    name: "hybrid App and Pages Router",
    fixture: "hybrid-get-static-paths-single-call",
    hybrid: true,
    pages: [
      "chain-slug",
      "chain-rest",
      "posts",
      "root-string",
      "rewrite-before",
      "rewrite-after",
      "rewrite-to",
    ],
    unrendered: ["/rewrite-before/a", "/rewrite-after/a"],
    paths: [
      "/chain/slug-listed",
      "/chain/rest-listed",
      "/posts/a",
      "/posts/b",
      "/root-string",
      "/root-string/x",
      "/rewrite-to/a",
    ],
  },
  // Under `output: "export"` the build doesn't leave a rewritten path to
  // runtime: it still exports a page for every listed path. Which page a
  // rewritten path exports, and so `rewrite-to`'s getStaticPaths calls, is
  // left as it was (`uncounted`).
  ...[false, true].map((hybrid) => ({
    name: `${hybrid ? "hybrid App and Pages Router" : "Pages Router"} with output: "export"`,
    fixture: `${hybrid ? "hybrid" : "pages"}-get-static-paths-single-call-export`,
    hybrid,
    // The Pages-only export also has the long catch-all path, which fails the
    // build when its render is refused.
    pages: [...(hybrid ? [] : ["long"]), "rewrite-before", "rewrite-after"],
    uncounted: ["rewrite-to"],
    unrendered: [],
    paths: [
      ...(hybrid ? [] : [LONG_PATH]),
      "/rewrite-before/a",
      "/rewrite-after/a",
      "/rewrite-to/a",
    ],
    exported: ["rewrite-before/a.html", "rewrite-after/a.html", "rewrite-to/a.html"],
  })),
  // Last: loading a Worker bundle replaces this process's `process` global.
  // Rendered through the Worker's request and response stages, which drop the
  // prerender secret and rebuild the execution context.
  ...[false, true].map((hybrid) => ({
    name: `${hybrid ? "hybrid" : "Pages Router"} on Cloudflare Workers`,
    fixture: `cf-${hybrid ? "hybrid" : "pages"}-get-static-paths-single-call`,
    hybrid,
    cloudflare: true,
    pages: ["chain-slug", "chain-rest", "posts", "root-string"],
    unrendered: [],
    paths: [
      "/chain/slug-listed",
      "/chain/rest-listed",
      "/posts/a",
      "/posts/b",
      "/root-string",
      "/root-string/x",
    ],
  })),
])(
  "$name: Pages prerender getStaticPaths",
  ({ fixture, hybrid, pages, uncounted = [], unrendered, paths, exported, cloudflare }) => {
    it("calls getStaticPaths once per page while prerendering its paths", async () => {
      const root = await createIsolatedFixture(
        path.resolve(import.meta.dirname, "fixtures", fixture),
        "vinext-gsp-single-",
        undefined,
        cloudflare
          ? path.resolve(import.meta.dirname, "fixtures/cf-app-basic/node_modules")
          : undefined,
      );
      try {
        const plugins: PluginOption[] = [
          vinext(hybrid ? { appDir: root } : { disableAppRouter: true }),
        ];
        if (cloudflare) {
          const vitePlugin = (await import(
            pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs"))
              .href
          )) as {
            cloudflare: (options?: {
              inspectorPort?: false;
              viteEnvironment?: { name: string; childEnvironments?: string[] };
            }) => PluginOption;
          };
          plugins.push(
            vitePlugin.cloudflare({
              inspectorPort: false,
              viteEnvironment: hybrid
                ? { name: "rsc", childEnvironments: ["ssr"] }
                : { name: "ssr" },
            }),
          );
        }
        const builder = await createBuilder({
          root,
          configFile: false,
          logLevel: "silent",
          plugins,
        });
        await builder.buildApp();

        // Each page's getStaticPaths appends its name to this file on every
        // call, in whichever prerender process runs it.
        const log = path.join(root, "calls.log");
        fs.writeFileSync(log, "");
        process.env.VINEXT_GSP_CALL_LOG = log;
        // The prerender step `vite build` runs for `vinext({ prerender: true })`.
        const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
        await runPrerender({
          root,
          ...(cloudflare
            ? {
                routeRootConfig: {
                  ssrOutDir: path.resolve(
                    root,
                    builder.environments.ssr?.config.build.outDir ?? "dist/server",
                  ),
                  clientOutDir: builder.environments.client?.config.build.outDir,
                },
              }
            : hybrid
              ? {}
              : { pagesBundlePath: path.join(root, "dist/server/entry.js") }),
        });

        const manifest = JSON.parse(
          fs.readFileSync(path.join(root, "dist/server/vinext-prerender.json"), "utf-8"),
        ) as { routes: Array<{ route: string; path?: string; status: string }> };
        const withStatus = (status: string) =>
          manifest.routes
            .filter((route) => route.status === status)
            .map((route) => route.path ?? route.route);
        expect(withStatus("rendered")).toEqual(expect.arrayContaining(paths));
        for (const unrenderedPath of unrendered) {
          expect(withStatus("rendered")).not.toContain(unrenderedPath);
        }

        for (const file of exported ?? []) {
          const html = fs.readFileSync(path.join(root, "dist/client", file), "utf8");
          expect(html).toMatch(/<p>rewrite-(before|after|to) /);
        }

        const calls = fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter((call) => call && !uncounted.includes(call))
          .sort();
        expect(calls).toEqual([...pages].sort());
      } finally {
        await removeIsolatedFixture(root);
      }
    }, 120_000);
  },
);
