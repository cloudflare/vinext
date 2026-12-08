import { afterEach, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";

const tempDirs: string[] = [];

type NitroSetupTarget = {
  options: {
    dev?: boolean;
    preset?: string;
    baseURL?: string;
    serveStatic?: boolean | string;
    plugins?: string[];
    virtual?: Record<string, string | (() => string)>;
    output?: { publicDir?: string };
    publicAssets?: { dir: string; baseURL?: string; fallthrough?: boolean; maxAge?: number }[];
    routeRules?: Record<string, Record<string, unknown>>;
    traceDeps?: (string | RegExp)[];
  };
  hooks?: { callHook(name: string, ...args: unknown[]): Promise<unknown> };
};

// Nitro's hooks. vinext wraps callHook, so each setup gets its own.
const nitroHooks = () => ({ callHook: async () => {} });

type NitroSetup = NonNullable<NonNullable<NitroSetupPlugin["nitro"]>["setup"]>;

type NitroSetupPlugin = {
  nitro?: {
    setup?: (nitro: NitroSetupTarget) => Promise<void> | void;
  };
} & Plugin;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isPlugin(plugin: unknown): plugin is Plugin {
  return !!plugin && !Array.isArray(plugin) && typeof plugin === "object" && "name" in plugin;
}

function findNamedPlugin(plugins: ReturnType<typeof vinext>, name: string) {
  return plugins.find((plugin): plugin is Plugin => isPlugin(plugin) && plugin.name === name);
}

function makeTempProject(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "test-project", private: true }, null, 2),
  );
  return root;
}

function writeProjectFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function createAppProject(): string {
  const root = makeTempProject("vinext-nitro-app-");
  writeProjectFile(
    root,
    "app/layout.tsx",
    "export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n",
  );
  writeProjectFile(
    root,
    "app/page.tsx",
    "export default function Home() { return <div>home</div>; }\n",
  );
  writeProjectFile(
    root,
    "app/blog/[slug]/page.tsx",
    [
      'import { cookies } from "next/headers";',
      "export const revalidate = 60;",
      "export default async function BlogPage() {",
      '  const session = (await cookies()).get("session")?.value;',
      "  return <div>blog for {session}</div>;",
      "}",
      "",
    ].join("\n"),
  );
  writeProjectFile(
    root,
    "app/isr/page.tsx",
    [
      "export const revalidate = 3600;",
      "export default function IsrPage() {",
      "  return <div>{new Date().toISOString()}</div>;",
      "}",
      "",
    ].join("\n"),
  );
  return root;
}

function createPagesProject(): string {
  const root = makeTempProject("vinext-nitro-pages-");
  writeProjectFile(
    root,
    "pages/index.tsx",
    "export default function Home() { return <div>home</div>; }\n",
  );
  writeProjectFile(
    root,
    "pages/blog/[slug].tsx",
    [
      "export async function getStaticProps() {",
      "  return { props: {}, revalidate: 45 };",
      "}",
      "",
      "export default function BlogPage() {",
      "  return <div>blog</div>;",
      "}",
      "",
    ].join("\n"),
  );
  return root;
}

async function initializeNitroSetupPlugin(root: string): Promise<NitroSetupPlugin> {
  const plugins = vinext({ appDir: root, rsc: false }) as ReturnType<typeof vinext>;
  const configPlugin = findNamedPlugin(plugins, "vinext:config") as Plugin & {
    config?: (
      config: { root: string; plugins: unknown[] },
      env: { command: "build"; mode: string },
    ) => Promise<unknown>;
  };
  if (!configPlugin?.config) {
    throw new Error("vinext:config plugin not found");
  }

  // Passing empty plugins array means hasNitroPlugin=false in the closure,
  // but the nitro.setup hook doesn't gate on hasNitroPlugin (Nitro calls it directly).
  await configPlugin.config({ root, plugins: [] }, { command: "build", mode: "production" });

  const nitroPlugin = findNamedPlugin(plugins, "vinext:nitro-setup") as NitroSetupPlugin;
  const setup = nitroPlugin?.nitro?.setup;
  if (!setup) {
    throw new Error("vinext:nitro-setup plugin not found");
  }
  // Nitro always passes its hooks.
  const setupWithHooks: NitroSetup = (nitro) =>
    setup({ ...nitro, hooks: nitro.hooks ?? nitroHooks() });
  return { ...nitroPlugin, nitro: { ...nitroPlugin.nitro, setup: setupWithHooks } };
}

// Only a header rule: compiled service workers are revalidated on every use.
const SERVICE_WORKER_HEADERS = {
  "cache-control": "public, max-age=0, must-revalidate",
  "service-worker-allowed": "/",
};

describe("vinext Nitro setup integration", () => {
  it("propagates server externals to Nitro traceDeps", async () => {
    const root = createAppProject();
    writeProjectFile(
      root,
      "next.config.mjs",
      `export default { serverExternalPackages: ["custom-apm", "@scope/traced"] };\n`,
    );
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = {
      options: {
        dev: false,
        routeRules: {},
        traceDeps: ["existing-trace", "pg"],
      },
    };

    await nitroPlugin.nitro!.setup!(nitro);
    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.traceDeps?.slice(0, 2)).toEqual(["existing-trace", "pg"]);
    expect(nitro.options.traceDeps).toContain("custom-apm");
    expect(nitro.options.traceDeps).toContain("@scope/traced");
    expect(new Set(nitro.options.traceDeps).size).toBe(nitro.options.traceDeps?.length);
    // Next.js' defaults are one pattern, so Nitro keeps them external when
    // they're imported without copying the ones that aren't (#3950).
    const patterns = nitro.options.traceDeps?.filter((entry) => entry instanceof RegExp) ?? [];
    expect(patterns).toHaveLength(1);
    const defaults = patterns[0] as RegExp;
    // Nitro joins the sources between package-path boundaries.
    const nitroPattern = new RegExp(
      `(?:^|[/\\\\]node_modules[/\\\\])(?:${defaults.source})(?:[/\\\\]|$)`,
    );
    expect(nitroPattern.test("/app/node_modules/mongodb/lib/index.js")).toBe(true);
    expect(nitroPattern.test("/app/node_modules/@aws-sdk/client-s3/dist/index.js")).toBe(true);
    expect(nitroPattern.test("/app/node_modules/mongodb-extra/index.js")).toBe(false);
  });

  // Since nitrojs/nitro#4391, Nitro copies every package named in traceDeps
  // whether the server imports it or not.
  it("does not name Next.js' default server externals in Nitro traceDeps", async () => {
    const nitroPlugin = await initializeNitroSetupPlugin(createAppProject());
    const nitro: NitroSetupTarget = { options: { dev: false, routeRules: {} } };

    await nitroPlugin.nitro!.setup!(nitro);

    for (const name of ["playwright", "typescript", "webpack", "pg"]) {
      expect(nitro.options.traceDeps).not.toContain(name);
    }
  });

  // Adapted from community PR #3747 (cloudflare/vinext#3746).
  it("traces React so bundled CommonJS requires share the server's React copy", async () => {
    const root = createAppProject();
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = { options: { dev: false, routeRules: {} } };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.traceDeps).toContain("react");
    expect(nitro.options.traceDeps).toContain("react-dom");
  });

  it("leaves React to the bundle when transpilePackages opts it in", async () => {
    const root = createAppProject();
    writeProjectFile(root, "next.config.mjs", `export default { transpilePackages: ["react"] };\n`);
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = { options: { dev: false, routeRules: {} } };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.traceDeps).not.toContain("react");
    expect(nitro.options.traceDeps).toContain("react-dom");
  });

  // cloudflare/vinext#3765, adapted from community PR #3766: the files of an
  // absolute-URL assetPrefix are written to _next/static and published again
  // under the prefix's path.
  it("publishes build assets under an absolute-URL assetPrefix's path", async () => {
    const root = createAppProject();
    writeProjectFile(
      root,
      "next.config.mjs",
      `export default { assetPrefix: "https://cdn.example.com/custom-asset-prefix/" };\n`,
    );
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const publicDir = path.join(root, ".output/public");
    const nitro: NitroSetupTarget = { options: { dev: false, output: { publicDir } } };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.publicAssets).toEqual([
      {
        dir: path.join(publicDir, "_next/static"),
        baseURL: "/custom-asset-prefix/_next/static",
        fallthrough: true,
        maxAge: 0,
      },
    ]);
    expect(nitro.options.routeRules?.["/custom-asset-prefix/_next/static/**"]).toEqual({
      headers: { "cache-control": "public, max-age=31536000, immutable" },
    });
  });

  it.each([
    ["a path assetPrefix, written under its own path", "/custom-asset-prefix"],
    ["an absolute-URL assetPrefix without a path", "https://cdn.example.com"],
  ])("does not publish build assets again for %s", async (_, assetPrefix) => {
    const root = createAppProject();
    writeProjectFile(
      root,
      "next.config.mjs",
      `export default { assetPrefix: ${JSON.stringify(assetPrefix)} };\n`,
    );
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = {
      options: { dev: false, output: { publicDir: path.join(root, ".output/public") } },
    };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.publicAssets).toBeUndefined();
  });

  // A path-keyed Nitro response cache cannot see request-time dynamic usage,
  // so a `revalidate` page that reads cookies() would be replayed to other
  // users, and it would bypass vinext's on-demand revalidation even for static
  // ISR pages. vinext's own ISR cache serves both instead.
  it("does not add Nitro cache rules for App Router revalidate routes", async () => {
    const root = createAppProject();
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro = {
      options: {
        dev: false,
        routeRules: {
          "/blog/*": { headers: { "x-test": "1" } },
        },
      },
    };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.routeRules).toEqual({
      "/blog/*": { headers: { "x-test": "1" } },
      "/_next/static/service-worker/**": { headers: SERVICE_WORKER_HEADERS },
    });
  });

  it("does not add Nitro cache rules for Pages Router getStaticProps revalidate routes", async () => {
    const root = createPagesProject();
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro = { options: { dev: false, routeRules: {} } };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.routeRules).toEqual({
      "/_next/static/service-worker/**": { headers: SERVICE_WORKER_HEADERS },
    });
  });

  // vinext serves the public files its router resolves, such as a rewrite
  // destination, through Nitro's static handler.
  it("registers the public files plugin when Nitro's server serves static files", async () => {
    const root = createPagesProject();
    writeProjectFile(root, "public/a%20b.txt", "file\n");
    writeProjectFile(root, "public/%2Fsecret.txt", "file\n");
    writeProjectFile(root, "public/data.json", "{}\n");
    writeProjectFile(root, "public/uncopied.txt", "file\n");
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = {
      options: {
        dev: false,
        preset: "node-server",
        baseURL: "/",
        serveStatic: true,
        output: { publicDir: path.join(root, ".output/public") },
      },
    };

    await nitroPlugin.nitro!.setup!(nitro);
    await nitroPlugin.nitro!.setup!(nitro);
    // Nitro copies the public files, and `compressPublicAssets` writes its
    // compressed copies, after setup and before it bundles the server.
    for (const file of ["a%20b.txt", "%2Fsecret.txt", "data.json", "data.json.gz"]) {
      writeProjectFile(root, `.output/public/${file}`, "");
    }

    expect(nitro.options.plugins).toEqual([
      expect.stringMatching(/nitro-request-target-plugin\.(js|ts)$/),
      "#vinext/nitro-public-files",
    ]);
    const template = nitro.options.virtual?.["#vinext/nitro-public-files"];
    expect(typeof template).toBe("function");
    // Keyed as Nitro keys its static files: decoded, then joined to `/`. A
    // file Nitro didn't copy to its output isn't listed.
    expect((template as () => string)()).toContain(
      'publicAssets: ["/a b.txt","/data.json","/data.json.gz","/secret.txt"]',
    );
  });

  it("lists the files in Vite's resolved public directory", async () => {
    const root = createPagesProject();
    writeProjectFile(root, "public/default.txt", "file\n");
    writeProjectFile(root, "static/custom.txt", "file\n");
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    writeProjectFile(root, ".output/public/default.txt", "file\n");
    writeProjectFile(root, ".output/public/custom.txt", "file\n");
    const nitro: NitroSetupTarget = {
      options: {
        dev: false,
        preset: "node-server",
        baseURL: "/",
        serveStatic: true,
        output: { publicDir: path.join(root, ".output/public") },
      },
    };

    (nitroPlugin.configResolved as (config: { publicDir: string }) => void)({
      publicDir: path.join(root, "static"),
    });
    await nitroPlugin.nitro!.setup!(nitro);

    const template = nitro.options.virtual?.["#vinext/nitro-public-files"] as () => string;
    expect(template()).toContain('publicAssets: ["/custom.txt"]');
  });

  it.each([
    ["in dev", { dev: true, serveStatic: true }],
    ["when Nitro doesn't serve static files", { dev: false, serveStatic: false }],
    [
      "on AWS Amplify, whose CDN serves them",
      { dev: false, preset: "aws_amplify", serveStatic: true },
    ],
    ["under a Nitro baseURL", { dev: false, baseURL: "/docs/", serveStatic: true }],
  ])("does not register the public files plugin %s", async (_, options) => {
    const nitroPlugin = await initializeNitroSetupPlugin(createAppProject());
    const nitro: NitroSetupTarget = { options, hooks: nitroHooks() };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.plugins ?? []).not.toContain("#vinext/nitro-public-files");
    expect(nitro.options.virtual).toBeUndefined();
  });

  // It saves each request's raw target before h3 can rewrite req.url; the dev
  // server checks the raw target itself.
  it("registers the request-target plugin for builds only", async () => {
    const nitroPlugin = await initializeNitroSetupPlugin(createAppProject());
    const build: NitroSetupTarget = { options: { dev: false, serveStatic: false } };
    const dev: NitroSetupTarget = { options: { dev: true }, hooks: nitroHooks() };

    await nitroPlugin.nitro!.setup!(build);
    await nitroPlugin.nitro!.setup!(build);
    await nitroPlugin.nitro!.setup!(dev);

    expect(build.options.plugins).toEqual([
      expect.stringMatching(/nitro-request-target-plugin\.(js|ts)$/),
    ]);
    expect(dev.options.plugins).toBeUndefined();
  });

  it("propagates server externals during Nitro dev", async () => {
    const root = createAppProject();
    const nitroPlugin = await initializeNitroSetupPlugin(root);
    const nitro: NitroSetupTarget = {
      options: {
        dev: true,
        routeRules: {},
        traceDeps: ["existing-trace"],
      },
      hooks: nitroHooks(),
    };

    await nitroPlugin.nitro!.setup!(nitro);

    expect(nitro.options.routeRules).toEqual({});
    expect(nitro.options.traceDeps?.slice(0, 1)).toEqual(["existing-trace"]);
    expect(nitro.options.traceDeps?.some((entry) => entry instanceof RegExp)).toBe(true);
  });
});
