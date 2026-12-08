import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { findWorkersBuildConfig } from "../packages/vinext/src/utils/workers-build-output.js";

// Issue #2966: `vinext start` ran the Node production server on a Cloudflare
// Workers build, which it cannot load. It now runs `vite preview`, which
// @cloudflare/vite-plugin serves on workerd.

const cliPath = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-start-workers-"));
  roots.push(root);
  return root;
}

function writeFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe("findWorkersBuildConfig", () => {
  it("finds the Worker pinned to dist/server, as vinext init configures it", () => {
    const root = createRoot();
    writeFile(root, "dist/server/index.js", "export default {};\n");
    writeFile(root, "dist/server/wrangler.json", "{}\n");
    writeFile(root, "dist/client/index.html", "");

    expect(findWorkersBuildConfig(path.join(root, "dist"))).toBe(
      path.join(root, "dist", "server", "wrangler.json"),
    );
  });

  it("finds a Worker emitted under its own name by a bare cloudflare()", () => {
    const root = createRoot();
    writeFile(root, "dist/client/index.html", "");
    writeFile(root, "dist/my_app/index.js", "export default {};\n");
    writeFile(root, "dist/my_app/wrangler.json", "{}\n");

    expect(findWorkersBuildConfig(path.join(root, "dist"))).toBe(
      path.join(root, "dist", "my_app", "wrangler.json"),
    );
  });

  it("returns undefined for a Node build and for a missing outDir", () => {
    const root = createRoot();
    writeFile(root, "dist/server/index.js", "export default {};\n");
    writeFile(root, "dist/client/index.html", "");

    expect(findWorkersBuildConfig(path.join(root, "dist"))).toBeUndefined();
    expect(findWorkersBuildConfig(path.join(root, "missing"))).toBeUndefined();
  });
});

describe("vinext start on a Cloudflare Workers build", () => {
  it("delegates to vite preview with the port and host instead of the Node server", () => {
    const root = createRoot();
    writeFile(root, "package.json", JSON.stringify({ name: "workers-app", type: "module" }));
    // An App Router Worker build: its index.js sits where the Node server
    // looks for the RSC entry, so only wrangler.json identifies it.
    writeFile(root, "dist/server/index.js", "throw new Error('Node loaded the Worker');\n");
    writeFile(root, "dist/server/wrangler.json", "{}\n");
    writeFile(root, "dist/client/index.html", "");
    // A stand-in for the project-local Vite CLI that records its arguments.
    writeFile(
      root,
      "node_modules/vite/package.json",
      JSON.stringify({ name: "vite", type: "module", bin: { vite: "bin/vite.js" } }),
    );
    writeFile(
      root,
      "node_modules/vite/bin/vite.js",
      'import fs from "node:fs";\nfs.writeFileSync("vite-argv.json", JSON.stringify(process.argv.slice(2)));\n',
    );

    const result = spawnSync(
      process.execPath,
      [cliPath, "start", "--port", "4321", "--hostname", "127.0.0.1"],
      { cwd: root, encoding: "utf-8", timeout: 30_000 },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(root, "vite-argv.json"), "utf-8"))).toEqual([
      "preview",
      "--port",
      "4321",
      "--host",
      "127.0.0.1",
    ]);
  }, 40_000);
});
