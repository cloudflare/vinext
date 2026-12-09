import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";

const execFileAsync = promisify(execFile);

describe("decodePrerenderedFlight", () => {
  it("decodes a client-reference row that names chunks without preinitializing them", async () => {
    // Flight needs the react-server condition, so the real codec runs in a
    // subprocess (as in app-render-dependency.test.ts). @vitejs/plugin-rsc's
    // own modules read import.meta.env, so Vite inlines them; the vendored
    // react-server-dom builds are CommonJS and stay external, which also keeps
    // one copy shared with the renderer below.
    //
    // The row names chunks like vinext's production client manifest does
    // (app-client-reference-manifest.ts). Without `moduleLoading: null`, React's
    // Flight client preinitializes them and throws reading `undefined.prefix`.
    const script = String.raw`
      import React from "react";
      import { createServer } from "vite";
      import {
        registerClientReference,
        renderToReadableStream,
      } from "@vitejs/plugin-rsc/vendor/react-server-dom/server.edge";

      const vendor = "@vitejs/plugin-rsc/vendor/react-server-dom/";
      const vite = await createServer({
        appType: "custom",
        configFile: false,
        logLevel: "silent",
        mode: "production",
        server: { middlewareMode: true },
        ssr: {
          noExternal: ["@vitejs/plugin-rsc"],
          external: [vendor + "client.edge", vendor + "server.edge"],
        },
      });

      try {
        const Button = registerClientReference(
          () => {
            throw new Error("client reference called on the server");
          },
          "/app/button.tsx",
          "Button",
        );
        const bundlerConfig = {
          "/app/button.tsx#Button": {
            id: "/app/button.tsx",
            name: "Button",
            chunks: ["button", "/assets/button.js"],
            async: true,
          },
        };
        const rscData = await new Response(
          renderToReadableStream(
            { page: React.createElement(Button, { label: "hi" }) },
            bundlerConfig,
          ),
        ).arrayBuffer();

        // The RSC entry installs this through plugin-rsc's runtime, and the
        // plugin rewrites React's __webpack_require__ to __vite_rsc_require__
        // (plugin-rsc core/plugin.js); outside a Vite build both are wired here.
        const { setRequireModule } = await vite.ssrLoadModule("@vitejs/plugin-rsc/core/rsc");
        setRequireModule({
          load: async (id) => {
            throw new Error("unexpected server module " + id);
          },
        });
        globalThis.__webpack_require__ = (id) => globalThis.__vite_rsc_require__(id);

        const { decodePrerenderedFlight } = await vite.ssrLoadModule(
          "/packages/vinext/src/server/app-prefetch-hints-flight.ts",
        );
        const decoded = await decodePrerenderedFlight(rscData);
        const reencoded = await new Response(
          renderToReadableStream(decoded, bundlerConfig),
        ).text();
        process.stdout.write(JSON.stringify({ reencoded }));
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

    const { reencoded } = JSON.parse(stdout) as { reencoded: string };
    // Re-encoding the decoded model yields the same client reference row, so
    // the collector measures the payload the page actually sent.
    expect(reencoded).toContain('I["/app/button.tsx",["button","$1"],"Button",1]');
    expect(reencoded).toContain('{"page":["$","$L2",null,{"label":"hi"}]}');
    // The subprocess's own timeout ends it first.
  }, 90_000);
});
