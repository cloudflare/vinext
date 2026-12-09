import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { Plugin } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";

// cloudflare/vinext#3439: Nitro builds bundle the RSC environment's
// dependencies, so a bare import inside a dependency that resolves nowhere
// (Next.js' test/e2e/esm-externals packages guard `import("fail")` behind
// `if (Math.random() < 0)`) failed the build. Next.js leaves such packages
// external on the server (packages/next/src/build/handle-externals.ts).

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type ResolveHandler = (
  this: unknown,
  source: string,
  importer: string | undefined,
  options: Record<string, unknown>,
) => Promise<unknown>;

async function setUpPlugin(plugins: unknown[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-unresolved-"));
  tempDirs.push(root);
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  fs.mkdirSync(path.join(root, "app"));
  fs.writeFileSync(
    path.join(root, "app/layout.tsx"),
    "export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n",
  );
  fs.writeFileSync(
    path.join(root, "app/page.tsx"),
    "export default function Page() { return null; }\n",
  );
  const all = vinext({ appDir: root, rsc: false }) as Plugin[];
  const configPlugin = all.find((plugin) => plugin?.name === "vinext:config") as Plugin & {
    config(config: unknown, env: unknown): Promise<unknown>;
  };
  await configPlugin.config({ root, plugins }, { command: "build", mode: "production" });
  const plugin = all.find(
    (candidate) => candidate?.name === "vinext:nitro-unresolved-dependency-imports",
  ) as Plugin & { resolveId: { filter: { id: RegExp }; handler: ResolveHandler } };
  return { root, plugin };
}

function context(environmentName: string, resolved: unknown = null) {
  return {
    environment: { name: environmentName },
    resolve: async () => resolved,
  };
}

describe("vinext:nitro-unresolved-dependency-imports", () => {
  it("leaves an unresolvable bare import inside a dependency external", async () => {
    const { root, plugin } = await setUpPlugin([{ name: "nitro" }]);
    const importer = path.join(root, "node_modules/esm-package1/correct.mjs");

    for (const environmentName of ["rsc", "nitro"]) {
      await expect(
        plugin.resolveId.handler.call(context(environmentName), "fail", importer, {}),
      ).resolves.toEqual({ id: "fail", external: true });
    }
  });

  it("keeps a dependency import that resolves", async () => {
    const { root, plugin } = await setUpPlugin([{ name: "nitro" }]);
    const resolved = { id: "/abs/node_modules/real/index.js" };

    await expect(
      plugin.resolveId.handler.call(
        context("rsc", resolved),
        "real",
        path.join(root, "node_modules/esm-package1/correct.mjs"),
        {},
      ),
    ).resolves.toBe(resolved);
  });

  it("still fails app code and builds without Nitro", async () => {
    const withNitro = await setUpPlugin([{ name: "nitro" }]);
    await expect(
      withNitro.plugin.resolveId.handler.call(
        context("rsc"),
        "fail",
        path.join(withNitro.root, "app/page.tsx"),
        {},
      ),
    ).resolves.toBeNull();

    const withoutNitro = await setUpPlugin([]);
    await expect(
      withoutNitro.plugin.resolveId.handler.call(
        context("rsc"),
        "fail",
        path.join(withoutNitro.root, "node_modules/esm-package1/correct.mjs"),
        {},
      ),
    ).resolves.toBeNull();
  });

  it("only claims bare specifiers", async () => {
    const { plugin } = await setUpPlugin([{ name: "nitro" }]);
    const filter = plugin.resolveId.filter.id;
    for (const id of ["fail", "@scope/pkg", "pkg/sub/path.js"]) expect(filter.test(id)).toBe(true);
    for (const id of ["./x", "../x", "/abs", "\0virtual", "node:fs", "virtual:x", "#internal"]) {
      expect(filter.test(id)).toBe(false);
    }
  });
});
