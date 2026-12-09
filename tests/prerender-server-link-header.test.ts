import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { startProdServer } from "../packages/vinext/src/server/prod-server.js";

// A Link header at Next's `reactMaxHeadersLength` test value (10000): 88
// preloads of 113 characters, as test/e2e/app-dir/react-max-headers-length.
const LINK = Array.from(
  { length: 88 },
  (_, i) =>
    `</?q=some+string+that+spans+lots+of+characters&i=${String(i).padStart(2, "0")}>; rel=preload; as="font"; type="font/woff2"; crossorigin=""`,
).join(", ");

function createBuild(): string {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prerender-link-header-"));
  fs.mkdirSync(path.join(outDir, "server"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "client"), { recursive: true });
  // The page answer a prerender render produces: the public Link and the
  // build's own copy of the renderer's Link (cloudflare/vinext#4596).
  fs.writeFileSync(
    path.join(outDir, "server/index.js"),
    `const link = ${JSON.stringify(LINK)};
export default () =>
  new Response("<p>hello world</p>", {
    headers: { "content-type": "text/html", link, "x-vinext-prerender-link": link },
  });`,
  );
  return outDir;
}

describe("prerender server Link header", () => {
  it("answers the build with the renderer's Link once, under undici's header limit", async () => {
    const outDir = createBuild();
    const { server, port } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
      silent: true,
      purpose: "prerender",
    });
    try {
      // Both copies together pass the 16 KiB limit, and the build's fetch
      // failed with UND_ERR_HEADERS_OVERFLOW.
      expect(LINK.length * 2).toBeGreaterThan(16 * 1024);
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-vinext-prerender-link")).toBe(LINK);
      expect(response.headers.get("link")).toBeNull();
      expect(await response.text()).toBe("<p>hello world</p>");
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
