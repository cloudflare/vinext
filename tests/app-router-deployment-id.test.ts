import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, fetchRsc, startFixtureServer } from "./helpers.js";

describe("App Router deployment ID", () => {
  let baseUrl: string;
  let previousNextDeploymentId: string | undefined;
  let previousVinextDeploymentId: string | undefined;
  let server: ViteDevServer | undefined;
  let tmpDir: string | undefined;

  beforeAll(async () => {
    previousNextDeploymentId = process.env.NEXT_DEPLOYMENT_ID;
    previousVinextDeploymentId = process.env.__VINEXT_DEPLOYMENT_ID;
    process.env.NEXT_DEPLOYMENT_ID = "test-deployment-id";
    delete process.env.__VINEXT_DEPLOYMENT_ID;

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-app-rsc-dpl-"));
    await fsp.cp(APP_FIXTURE_DIR, tmpDir, { recursive: true });
    await fsp.rm(path.join(tmpDir, "node_modules", ".vite"), { recursive: true, force: true });

    ({ server, baseUrl } = await startFixtureServer(tmpDir, { appRouter: true }));
  }, 30000);

  afterAll(async () => {
    await server?.close();
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
    if (previousNextDeploymentId === undefined) {
      delete process.env.NEXT_DEPLOYMENT_ID;
    } else {
      process.env.NEXT_DEPLOYMENT_ID = previousNextDeploymentId;
    }
    if (previousVinextDeploymentId === undefined) {
      delete process.env.__VINEXT_DEPLOYMENT_ID;
    } else {
      process.env.__VINEXT_DEPLOYMENT_ID = previousVinextDeploymentId;
    }
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/deployment-skew/deployment-skew.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/deployment-skew/deployment-skew.test.ts
  it("sets the deployment ID header on RSC responses", async () => {
    const res = await fetchRsc(baseUrl, "/about");

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-component");
    expect(res.headers.get("x-nextjs-deployment-id")).toBe("test-deployment-id");
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/deployment-skew/deployment-skew.test.ts
  // https://github.com/vercel/next.js/blob/abb0567fd10920f677497e857be9e61160b14a13/test/e2e/app-dir/segment-cache/deployment-skew/deployment-skew.test.ts
  it("sets the deployment ID header on a Server Action response", async () => {
    const res = await fetchRsc(baseUrl, "/actions", {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "x-rsc-action": "/app/actions/actions.ts#firstAliasedAction",
      },
      body: JSON.stringify(["deployment-id-check"]),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/x-component");
    expect(await res.text()).toContain("aliased:deployment-id-check");
    expect(res.headers.get("x-nextjs-deployment-id")).toBe("test-deployment-id");
  });
});
