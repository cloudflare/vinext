import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";

const execFileAsync = promisify(execFile);

describe("collectAppPageSegmentData on a real Flight payload", () => {
  it("keeps a partial shell's hole postponed in its segment, and the rest complete", async () => {
    // Flight needs the react-server condition, so the real codec runs in a
    // subprocess, as in app-prefetch-hints-flight.test.ts.
    //
    // The page's shell is prerendered and halted with a Suspense boundary
    // whose content never resolves: the payload has no row for it. Next.js
    // decodes such a payload with a stream that never closes
    // (collect-segment-data.tsx:189-192, 1446-1475), so the hole stays
    // pending and is re-encoded postponed; a closed stream would reject it
    // ("Connection closed") and the segment would carry an error row.
    const script = String.raw`
      import React from "react";
      import { createServer } from "vite";
      import { prerender } from "@vitejs/plugin-rsc/vendor/react-server-dom/static.edge";

      const vendor = "@vitejs/plugin-rsc/vendor/react-server-dom/";
      const vite = await createServer({
        appType: "custom",
        configFile: false,
        logLevel: "silent",
        mode: "production",
        server: { middlewareMode: true },
        ssr: {
          noExternal: ["@vitejs/plugin-rsc"],
          external: [vendor + "client.edge", vendor + "server.edge", vendor + "static.edge"],
        },
      });

      try {
        const { setRequireModule } = await vite.ssrLoadModule("@vitejs/plugin-rsc/core/rsc");
        setRequireModule({
          load: async (id) => {
            throw new Error("unexpected server module " + id);
          },
        });
        globalThis.__webpack_require__ = (id) => globalThis.__vite_rsc_require__(id);

        const { AppElementsWire } = await vite.ssrLoadModule(
          "/packages/vinext/src/server/app-elements.ts",
        );
        const { collectAppPageSegmentData } = await vite.ssrLoadModule(
          "/packages/vinext/src/server/app-segment-data.ts",
        );

        const never = new Promise(() => {});
        async function Hole() {
          await never;
          return null;
        }
        const rootLayoutId = AppElementsWire.encodeLayoutId("/");
        const pageId = AppElementsWire.encodePageId("/blog/[slug]", null);
        const model = {
          [rootLayoutId]: React.createElement("main", null, "complete layout"),
          [pageId]: React.createElement(
            React.Suspense,
            { fallback: "loading" },
            React.createElement(Hole),
          ),
        };
        const controller = new AbortController();
        const shell = prerender(model, {}, { signal: controller.signal, onError() {} });
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.abort();
        const rscData = await new Response((await shell).prelude).arrayBuffer();

        const errors = [];
        const consoleError = console.error;
        console.error = (...args) => errors.push(args.map(String).join(" "));
        let segments;
        try {
          segments = await collectAppPageSegmentData(rscData, {
            buildId: "test-build",
            params: { slug: "hello" },
            prerender: (body, options) => prerender(body, {}, options),
            route: {
              layoutTreePositions: [0],
              layouts: [{}],
              page: {},
              routeSegments: ["blog", "[slug]"],
              slots: null,
            },
          });
        } finally {
          console.error = consoleError;
        }
        const text = (key) => new TextDecoder().decode(segments[key]);
        process.stdout.write(
          JSON.stringify({
            errors,
            layout: text("/_index"),
            page: text("/blog/$d$slug/__PAGE__"),
          }),
        );
      } finally {
        await vite.close();
      }
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--conditions", "react-server", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, NODE_ENV: "production" },
        // Starting Vite in the subprocess takes most of it.
        timeout: 60_000,
      },
    );

    const { errors, layout, page } = JSON.parse(stdout) as {
      errors: string[];
      layout: string;
      page: string;
    };
    expect(errors).toEqual([]);
    expect(layout).toContain("complete layout");
    expect(layout).toContain('"isPartial":false');
    expect(page).toContain("loading");
    expect(page).toContain('"isPartial":true');
    // No error row: the hole was halted, not rejected.
    expect(page).not.toMatch(/^[0-9a-f]+:E/m);
    expect(page).not.toContain("Connection closed");
    // The subprocess's own timeout ends it first.
  }, 90_000);
});
