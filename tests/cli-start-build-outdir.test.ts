import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const cliPath = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// An App Router build whose server entry is `serverEntry`.
function writeBuild(root: string, outDir: string, serverEntry: string): void {
  fs.mkdirSync(path.join(root, outDir, "server"), { recursive: true });
  fs.mkdirSync(path.join(root, outDir, "client"), { recursive: true });
  fs.writeFileSync(path.join(root, outDir, "server/index.js"), serverEntry);
}

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("server has no TCP address");
  return address.port;
}

async function readServedBuild(root: string, args: string[]): Promise<string> {
  const port = await findFreePort();
  const env = { ...process.env };
  Reflect.deleteProperty(env, "VINEXT_TEST_START_PROJECT");
  const child: ChildProcess = spawn(
    process.execPath,
    [cliPath, "start", "--port", String(port), "--hostname", "127.0.0.1", ...args],
    { cwd: root, env, stdio: "ignore" },
  );
  cleanups.push(() => child.kill());

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`vinext start exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      return await response.text();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("vinext start did not answer in time");
}

describe("vinext start --outDir", () => {
  it("serves the build output in --outDir, and dist without it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-start-outdir-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    writeBuild(root, "dist", 'export default () => new Response("dist");');
    writeBuild(root, "out", 'export default () => new Response("out");');

    expect(await readServedBuild(root, ["--outDir", "out"])).toBe("out");
    expect(await readServedBuild(root, [])).toBe("dist");
  }, 40_000);
});

describe("vinext start [directory]", () => {
  // Next.js's CLI production tests also start a build by passing its project directory:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/cli/cli.test.ts
  it("serves the selected project's build and loads its production env", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-start-project-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const app = path.join(root, "apps/web");
    writeBuild(root, "dist", 'export default () => new Response("wrong project");');
    const server = (build: string) =>
      `export default () => new Response("${build}:" + process.env.VINEXT_TEST_START_PROJECT);`;
    writeBuild(app, "dist", server("dist"));
    writeBuild(app, "custom-output", server("custom"));
    fs.writeFileSync(path.join(root, ".env.production"), "VINEXT_TEST_START_PROJECT=parent\n");
    fs.writeFileSync(path.join(app, ".env.production"), "VINEXT_TEST_START_PROJECT=app\n");

    expect(await readServedBuild(root, ["apps/web"])).toBe("dist:app");
    expect(await readServedBuild(root, ["--outDir", "custom-output", app])).toBe("custom:app");
  }, 40_000);
});
