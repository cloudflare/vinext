import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

// The checked-in port of Next.js' worker suite. Next.js runs
// `should support loading PNG files in web workers` in dev too:
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/worker/worker.test.ts
const FIXTURE_DIR = path.resolve(import.meta.dirname, "e2e/nextjs-worker/fixture");

describe("dev worker image imports", () => {
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("gives a dynamic image import in a worker the StaticImageData shape", async () => {
    // Vite dev serves a worker entry from the client environment, as the
    // browser requests it after `new Worker(new URL("../png-worker", import.meta.url))`.
    const workerResponse = await fetch(`${baseUrl}/app/png-worker.ts?worker_file&type=module`);
    expect(workerResponse.status).toBe(200);
    const workerCode = await workerResponse.text();

    const metadataImport = /import\("(\/@id\/__x00__vinext-worker-image-meta:[^"]+)"\)/.exec(
      workerCode,
    );
    expect(metadataImport, workerCode).not.toBeNull();
    expect(workerCode).toMatch(/src: url\.default,\s*width: metadata\.default\.width/);

    const metadataResponse = await fetch(`${baseUrl}${metadataImport![1]}`);
    expect(metadataResponse.status).toBe(200);
    expect(await metadataResponse.text()).toContain('export default {"width":1,"height":1}');
  });
});
