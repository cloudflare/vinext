/**
 * Next.js resolves and compiles every file with the one project tsconfig
 * (Turbopack: `TsConfigHandling::Fixed` in next-core's client and server
 * contexts; webpack: JsConfigPathsPlugin and the SWC options read the project
 * jsConfig). vinext passes that config as Vite's top-level `tsconfig`, so
 * Rolldown and oxc do not pick the nearest tsconfig per file.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { build } from "vite";
import vinext from "../packages/vinext/src/index.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const cleanup of cleanups) cleanup();
});

function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-tsconfig-project-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.symlinkSync(ROOT_NODE_MODULES, path.join(root, "node_modules"), "junction");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(root, "next.config.mjs"), "export default {};\n");
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
  }
  return root;
}

function readOutput(dir: string): string {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name))
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

describe("project tsconfig for every file", () => {
  // Next.js's default `include` lists only TypeScript files, and a nested
  // tsconfig without `baseUrl` sits next to the importer: `paths` and
  // `baseUrl` from the project config still apply to the `.js` file.
  it("applies the project paths and baseUrl to a file outside include under a nested tsconfig", async () => {
    const root = createProject({
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ES2017",
            jsx: "react-jsx",
            baseUrl: ".",
            paths: { "@/*": ["./*"] },
          },
          include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
        },
        null,
        2,
      ),
      "lib/tsconfig.json": JSON.stringify({ compilerOptions: { allowJs: true } }, null, 2),
      "lib/value.ts": `export const value = "MARKER_PATHS_ALIAS";\n`,
      "shared/label.ts": `export const label = "MARKER_BASE_URL";\n`,
      "lib/widget.js": `import { value } from "@/lib/value";
import { label } from "shared/label";
export const widget = value + " " + label;
`,
      "pages/index.tsx": `import { widget } from "../lib/widget.js";
export default function Home() {
  return <p>{widget}</p>;
}
`,
    });
    const outDir = path.join(root, "dist", "server");

    await build({
      root,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: {
        outDir,
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
    });

    const output = readOutput(outDir);
    expect(output).toContain("MARKER_PATHS_ALIAS");
    expect(output).toContain("MARKER_BASE_URL");
  }, 180_000);
});

// `B` sets `x` in its constructor and has a `y` setter. [[Set]] semantics
// (Next.js: webpack's `Boolean(useDefineForClassFields)`, Turbopack's swc
// default) keep the base-set `x` and assign `y` through the setter; define
// semantics redefine both as own fields.
const CLASS_FIELDS_PROBE = `export const log: string[] = [];
class B {
  constructor() {
    (this as { x?: number }).x = 5;
  }
  set y(value: number) {
    log.push("set y " + value);
  }
}
class A extends B {
  x!: number;
  y = 1;
}
const a = new A();
export const result = {
  x: a.x,
  ownY: Object.prototype.hasOwnProperty.call(a, "y"),
  log,
};
`;

async function buildClassFieldsProbe(compilerOptions: Record<string, unknown>) {
  const root = createProject({
    "tsconfig.json": JSON.stringify({ compilerOptions }, null, 2),
    "probe.ts": CLASS_FIELDS_PROBE,
    "pages/index.tsx": `export default function Home() {
  return <p>home</p>;
}
`,
  });
  const outDir = path.join(root, "dist", "probe");
  await build({
    root,
    configFile: false,
    plugins: [vinext({ disableAppRouter: true })],
    logLevel: "silent",
    build: {
      outDir,
      ssr: path.join(root, "probe.ts"),
      minify: false,
      rolldownOptions: { output: { entryFileNames: "probe.js" } },
    },
  });
  const probe = (await import(pathToFileURL(path.join(outDir, "probe.js")).href)) as {
    result: { x: unknown; ownY: boolean; log: string[] };
  };
  return probe.result;
}

describe("class fields", () => {
  it("uses [[Set]] semantics when the tsconfig leaves useDefineForClassFields unset", async () => {
    const result = await buildClassFieldsProbe({ target: "ES2022", jsx: "react-jsx" });
    expect(result).toEqual({ x: 5, ownY: false, log: ["set y 1"] });
  }, 180_000);

  it("keeps define semantics with an explicit useDefineForClassFields: true", async () => {
    const result = await buildClassFieldsProbe({
      target: "ES2022",
      jsx: "react-jsx",
      useDefineForClassFields: true,
    });
    expect(result).toEqual({ x: undefined, ownY: true, log: [] });
  }, 180_000);
});
