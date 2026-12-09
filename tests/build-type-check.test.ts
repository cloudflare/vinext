/**
 * The TypeScript step of `vite build`, ported from `next build`
 * (packages/next/src/build/type-check.ts, lib/verify-typescript-setup.ts,
 * lib/typescript/*).
 *
 * Ported from Next.js: test/e2e/app-dir/next-config-ts/type-error/,
 * next-config-ts-native-ts/type-error/ and next-config-ts-native-mts/type-error/
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/next-config-ts/type-error/next-config-ts-type-error-esm.test.ts
 * A type error in next.config.ts fails the build, and the output carries
 * TypeScript's message.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getFormattedDiagnostic } from "../packages/vinext/src/build/typescript/diagnostic-formatter.js";
import { parseJsonc, updateJsonc } from "../packages/vinext/src/build/typescript/jsonc.js";
import { formatInfo, type TypeCheckLog } from "../packages/vinext/src/build/typescript/log.js";
import {
  startTypeChecking,
  TypeCheckFailedError,
} from "../packages/vinext/src/build/typescript/type-check.js";
import { writeConfigurationDefaults } from "../packages/vinext/src/build/typescript/tsconfig-defaults.js";
import type {
  TypeScriptApi,
  TypeScriptDiagnostic,
} from "../packages/vinext/src/build/typescript/typescript-api.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTmpDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-type-check-")));
  tmpDirs.push(dir);
  return dir;
}

function writeFile(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function captureLog(): TypeCheckLog & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    color: false,
    info: (text) => lines.push(formatInfo(text)),
    warn: (text) => lines.push(`⚠ ${text}`),
    log: (text) => lines.push(text),
    error: (text) => lines.push(text),
  };
}

const NEXT_CONFIG_WITH_TYPE_ERROR = `import type { NextConfig } from 'next'

// type error
let foo: number = 'foo'

const nextConfig: NextConfig = {
  env: {
    foo,
  },
}

export default nextConfig
`;

/** An App Router project like the Next.js fixture, with the `typescript` and `@types` packages Next.js requires. */
function makeTypeScriptProject(tscScript: string): string {
  const root = makeTmpDir();
  writeFile(root, "package.json", "{}\n");
  writeFile(root, "next.config.ts", NEXT_CONFIG_WITH_TYPE_ERROR);
  writeFile(
    root,
    "app/page.tsx",
    "export default function Page() {\n  return <p>{process.env.foo}</p>\n}\n",
  );
  writeFile(
    root,
    "node_modules/typescript/package.json",
    JSON.stringify({ name: "typescript", version: "6.0.3", bin: { tsc: "bin/tsc" } }),
  );
  writeFile(root, "node_modules/typescript/bin/tsc", tscScript);
  for (const pkg of ["@types/react", "@types/node"]) {
    writeFile(root, `node_modules/${pkg}/package.json`, JSON.stringify({ name: pkg }));
    writeFile(root, `node_modules/${pkg}/index.d.ts`, "export {};\n");
  }
  return root;
}

// Stands in for the project's `tsc`: answers --showConfig, records its
// arguments, and reports the fixture's type error like tsc does.
const FAILING_TSC = `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--showConfig")) {
  process.stdout.write(JSON.stringify({ compilerOptions: { incremental: true } }));
  process.exit(0);
}
fs.writeFileSync(path.join(process.cwd(), "tsc-args.json"), JSON.stringify(args));
process.stdout.write("next.config.ts(4,5): error TS2322: Type 'string' is not assignable to type 'number'.\\n");
process.exit(2);
`;

const PASSING_TSC = `const args = process.argv.slice(2);
if (args.includes("--showConfig")) {
  process.stdout.write(JSON.stringify({ compilerOptions: {} }));
}
process.exit(0);
`;

describe("build type check", () => {
  it("fails the build with tsc's diagnostics for a type error in next.config.ts", async () => {
    const root = makeTypeScriptProject(FAILING_TSC);
    const log = captureLog();
    const stdout: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });

    await expect(
      startTypeChecking({
        root,
        typescript: {},
        appDir: path.join(root, "app"),
        pagesDir: null,
        log,
      }),
    ).rejects.toBeInstanceOf(TypeCheckFailedError);

    expect(stdout.join("")).toContain("Type 'string' is not assignable to type 'number'.");
    expect(log.lines).toContain("  Running TypeScript ...");
    expect(log.lines).toContain("Failed to type check.\n");
    expect(log.lines.some((line) => line.includes("Finished TypeScript"))).toBe(false);

    // Like next build, the first build of a TypeScript project creates its
    // tsconfig, whose default include covers next.config.ts and .mts files.
    const tsconfig = parseJsonc(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8")) as {
      include: string[];
    };
    expect(tsconfig.include).toEqual(
      expect.arrayContaining(["next-env.d.ts", "**/*.mts", "**/*.ts", "**/*.tsx"]),
    );
    expect(JSON.parse(fs.readFileSync(path.join(root, "tsc-args.json"), "utf8"))).toEqual([
      "--project",
      path.join(root, "tsconfig.json"),
      "--noEmit",
      "--declarationMap",
      "false",
      "--emitDeclarationOnly",
      "false",
      "--tsBuildInfoFile",
      path.join(root, ".next", "cache", ".tsbuildinfo"),
    ]);
  });

  it("passes when tsc reports no errors", async () => {
    const root = makeTypeScriptProject(PASSING_TSC);
    const log = captureLog();

    await startTypeChecking({
      root,
      typescript: {},
      appDir: path.join(root, "app"),
      pagesDir: null,
      log,
    });

    expect(log.lines.at(-1)).toMatch(/^ {2}✓ Finished TypeScript in \d+ms$/);
  });

  // `next build` checks the files of a Next.js app. The same app built by
  // Next.js has no Vite config: vinext adds it, and Vite loads it without a
  // type check, so the check leaves the loaded config file out.
  it("leaves the Vite config file the build loaded out of the check", async () => {
    const root = makeTypeScriptProject(`const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--showConfig")) {
  process.stdout.write(JSON.stringify({
    compilerOptions: {},
    files: ["./vite.config.ts", "./next.config.ts", "./app/page.tsx"],
  }));
  process.exit(0);
}
fs.writeFileSync(path.join(process.cwd(), "tsc-args.json"), JSON.stringify(args));
process.exit(0);
`);
    writeFile(root, "vite.config.ts", "export default {};\n");
    const log = captureLog();

    await startTypeChecking({
      root,
      typescript: {},
      appDir: path.join(root, "app"),
      pagesDir: null,
      viteConfigFile: path.join(root, "vite.config.ts"),
      log,
    });

    const derived = path.join(root, ".next", "cache", "tsconfig.type-check.json");
    const args = JSON.parse(fs.readFileSync(path.join(root, "tsc-args.json"), "utf8")) as string[];
    expect(args.slice(0, 2)).toEqual(["--project", derived]);
    // The derived config inherits everything else from the project's tsconfig,
    // which stays as the user wrote it.
    expect(JSON.parse(fs.readFileSync(derived, "utf8"))).toEqual({
      extends: path.join(root, "tsconfig.json"),
      files: [path.join(root, "next.config.ts"), path.join(root, "app", "page.tsx")],
      include: [],
    });
    expect(log.lines.at(-1)).toMatch(/^ {2}✓ Finished TypeScript in \d+ms$/);
  });

  it("skips validation with typescript.ignoreBuildErrors", async () => {
    const root = makeTypeScriptProject(FAILING_TSC);
    const log = captureLog();

    await startTypeChecking({
      root,
      typescript: { ignoreBuildErrors: true },
      appDir: path.join(root, "app"),
      pagesDir: null,
      log,
    });

    expect(log.lines[0]).toBe("  Skipping validation of types");
    expect(log.lines.at(-1)).toMatch(/Finished TypeScript config validation in \d+ms$/);
    expect(fs.existsSync(path.join(root, "tsc-args.json"))).toBe(false);
    // The tsconfig is still completed, as next build does.
    expect(fs.existsSync(path.join(root, "tsconfig.json"))).toBe(true);
  });

  it("does nothing for a project without TypeScript", async () => {
    const root = makeTmpDir();
    writeFile(root, "app/page.jsx", "export default function Page() { return null }\n");
    const log = captureLog();

    await startTypeChecking({
      root,
      typescript: {},
      appDir: path.join(root, "app"),
      pagesDir: null,
      log,
    });

    expect(fs.existsSync(path.join(root, "tsconfig.json"))).toBe(false);
    expect(log.lines.at(-1)).toMatch(/Finished TypeScript in \d+ms$/);
  });

  it("fails with the install command when TypeScript isn't installed", async () => {
    const root = makeTmpDir();
    writeFile(root, "package.json", "{}\n");
    writeFile(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(root, "pages/index.tsx", "export default function Page() { return null }\n");
    const log = captureLog();

    await expect(
      startTypeChecking({
        root,
        typescript: {},
        appDir: null,
        pagesDir: path.join(root, "pages"),
        log,
      }),
    ).rejects.toBeInstanceOf(TypeCheckFailedError);

    const output = log.lines.join("\n");
    expect(output).toContain(
      "It looks like you're trying to use TypeScript but do not have the required package(s) installed.",
    );
    expect(output).toContain("pnpm install --save-dev typescript @types/react @types/node");
  });

  describe("compiler API check in a worker", () => {
    const workerUrl = (name: string) =>
      new URL(`./fixtures/type-check-worker/${name}.mjs`, import.meta.url);

    it("fails the build when the worker reports errors, printing its output", async () => {
      const root = makeTmpDir();
      const log = captureLog();

      await expect(
        startTypeChecking({
          root,
          typescript: { useTypeScriptApi: true },
          appDir: null,
          pagesDir: null,
          workerUrl: workerUrl("failing-worker"),
          log,
        }),
      ).rejects.toBeInstanceOf(TypeCheckFailedError);
      expect(log.lines).toContain(`Type error: in ${root}`);
    });

    it("fails the build when the worker crashes", async () => {
      const log = captureLog();

      await expect(
        startTypeChecking({
          root: makeTmpDir(),
          typescript: { useTypeScriptApi: true },
          appDir: null,
          pagesDir: null,
          workerUrl: workerUrl("crashing-worker"),
          log,
        }),
      ).rejects.toBeInstanceOf(TypeCheckFailedError);
      expect(log.lines.join("\n")).toContain("type check worker crashed");
    });

    it("continues when the worker's check passes", async () => {
      const log = captureLog();

      await startTypeChecking({
        root: makeTmpDir(),
        typescript: { useTypeScriptApi: true },
        appDir: null,
        pagesDir: null,
        workerUrl: workerUrl("passing-worker"),
        log,
      });
      expect(log.lines.at(-1)).toMatch(/Finished TypeScript in \d+ms$/);
    });
  });
});

describe("type error formatting", () => {
  const fakeTs = {
    DiagnosticCategory: { Warning: 0, Error: 1, Suggestion: 2, Message: 3 },
    flattenDiagnosticMessageText: (message: TypeScriptDiagnostic["messageText"]) =>
      typeof message === "string" ? message : message.messageText,
  } as unknown as TypeScriptApi;

  function diagnosticAt(
    fileName: string,
    text: string,
    needle: string,
    messageText: string,
    code: number,
  ): TypeScriptDiagnostic {
    const start = text.indexOf(needle);
    return {
      file: {
        fileName,
        text,
        getFullText: () => text,
        getLineAndCharacterOfPosition: (position) => {
          const before = text.slice(0, position).split("\n");
          return { line: before.length - 1, character: before.at(-1)!.length };
        },
      },
      start,
      messageText,
      category: 1,
      code,
    };
  }

  it("prints the file position, the message and a code frame", () => {
    const diagnostic = diagnosticAt(
      "/project/next.config.ts",
      NEXT_CONFIG_WITH_TYPE_ERROR,
      "foo: number",
      "Type 'string' is not assignable to type 'number'.",
      2322,
    );

    expect(getFormattedDiagnostic(fakeTs, "/project", ".next", diagnostic, true, false)).toBe(
      [
        "./next.config.ts:4:5",
        "Type error: Type 'string' is not assignable to type 'number'.",
        "",
        "  2 |",
        "  3 | // type error",
        "> 4 | let foo: number = 'foo'",
        "    |     ^",
        "  5 |",
        "  6 | const nextConfig: NextConfig = {",
        "  7 |   env: {",
      ].join("\n"),
    );
  });

  it("explains a typed Link href to a route that doesn't exist", () => {
    const diagnostic = diagnosticAt(
      "/project/app/page.tsx",
      '<Link href="/nope" />\n',
      "href",
      `Type '"/nope"' is not assignable to type 'RouteImpl<"/nope"> | UrlObject'.`,
      2322,
    );

    expect(getFormattedDiagnostic(fakeTs, "/project", ".next", diagnostic, true, false)).toContain(
      'Type error: "/nope" is not an existing route. If it is intentional, please type it explicitly with `as Route`.',
    );
  });
});

describe("tsconfig defaults", () => {
  it("creates the tsconfig a first build of an App Router project gets", () => {
    const root = makeTmpDir();
    const tsconfigPath = path.join(root, "tsconfig.json");
    const log = captureLog();

    writeConfigurationDefaults("6.0.3", tsconfigPath, true, true, ".next", false, false, log);

    expect(JSON.parse(fs.readFileSync(tsconfigPath, "utf8"))).toEqual({
      compilerOptions: {
        target: "ES2017",
        lib: ["dom", "dom.iterable", "esnext"],
        allowJs: true,
        skipLibCheck: true,
        strict: false,
        noEmit: true,
        incremental: true,
        module: "esnext",
        esModuleInterop: true,
        moduleResolution: "bundler",
        resolveJsonModule: true,
        isolatedModules: true,
        jsx: "react-jsx",
        plugins: [{ name: "next" }],
      },
      include: [
        "next-env.d.ts",
        ".next/types/**/*.ts",
        ".next/dev/types/**/*.ts",
        "**/*.mts",
        "**/*.ts",
        "**/*.tsx",
      ],
      exclude: ["node_modules"],
    });
    expect(log.lines).toContain(
      "  We detected TypeScript in your project and created a tsconfig.json file for you.",
    );
  });

  it("keeps the user's comments and values when it completes a tsconfig", () => {
    const root = makeTmpDir();
    const tsconfigPath = path.join(root, "tsconfig.json");
    fs.writeFileSync(
      tsconfigPath,
      `{
  // project settings
  "compilerOptions": {
    "strict": true, /* keep strict */
    "module": "commonjs"
  },
  "include": [
    "src/**/*.ts",
  ],
}
`,
    );

    writeConfigurationDefaults(
      "6.0.3",
      tsconfigPath,
      false,
      false,
      ".next",
      true,
      false,
      captureLog(),
    );

    const content = fs.readFileSync(tsconfigPath, "utf8");
    expect(content).toContain("// project settings");
    expect(content).toContain("/* keep strict */");
    const config = parseJsonc(content) as {
      compilerOptions: Record<string, unknown>;
      include: string[];
      exclude: string[];
    };
    expect(config.compilerOptions.strict).toBe(true);
    // commonjs is an accepted module kind, so it stays; it rules out bundler resolution.
    expect(config.compilerOptions.module).toBe("commonjs");
    expect(config.compilerOptions.moduleResolution).toBe("node");
    expect(config.include).toEqual(["src/**/*.ts"]);
    expect(config.exclude).toEqual(["node_modules"]);
  });

  // Next.js's test harness copies a fixture's `*.test.ts` into the app and
  // sets NEXT_PRIVATE_LOCAL_DEV (test/lib/next-modes/next-deploy.ts). Those
  // files use Jest globals the app doesn't install, so the tsconfig leaves
  // them out, silently (lib/typescript/writeConfigurationDefaults.ts).
  it("leaves the Next.js harness's test files out under NEXT_PRIVATE_LOCAL_DEV", () => {
    vi.stubEnv("NEXT_PRIVATE_LOCAL_DEV", "1");
    const root = makeTmpDir();
    const tsconfigPath = path.join(root, "tsconfig.json");

    writeConfigurationDefaults(
      "6.0.3",
      tsconfigPath,
      true,
      true,
      ".next",
      false,
      false,
      captureLog(),
    );
    expect(JSON.parse(fs.readFileSync(tsconfigPath, "utf8")).exclude).toEqual([
      "node_modules",
      "**/*.test.ts",
      "**/*.test.tsx",
    ]);

    // An existing tsconfig gets them too, without a "mandatory changes" note.
    fs.writeFileSync(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2017",
          lib: ["dom", "dom.iterable", "esnext"],
          allowJs: true,
          skipLibCheck: true,
          strict: true,
          noEmit: true,
          incremental: true,
          module: "esnext",
          esModuleInterop: true,
          moduleResolution: "bundler",
          resolveJsonModule: true,
          isolatedModules: true,
          jsx: "react-jsx",
          plugins: [{ name: "next" }],
        },
        include: ["next-env.d.ts", ".next/types/**/*.ts", ".next/dev/types/**/*.ts", "**/*.ts"],
        exclude: ["node_modules", "**/*.test.ts"],
      }),
    );
    const log = captureLog();
    writeConfigurationDefaults("6.0.3", tsconfigPath, false, true, ".next", false, false, log);
    expect(JSON.parse(fs.readFileSync(tsconfigPath, "utf8")).exclude).toEqual([
      "node_modules",
      "**/*.test.ts",
      "**/*.test.tsx",
    ]);
    expect(log.lines.join("\n")).not.toContain("mandatory changes");
    expect(log.lines.join("\n")).not.toContain("NEXT_PRIVATE_LOCAL_DEV_TEST_FILES_EXCLUDE");
  });

  it("leaves a tsconfig that extends another one alone", () => {
    const root = makeTmpDir();
    const tsconfigPath = path.join(root, "tsconfig.json");
    const content = '{ "extends": "./base.json" }\n';
    fs.writeFileSync(tsconfigPath, content);

    writeConfigurationDefaults(
      "6.0.3",
      tsconfigPath,
      false,
      true,
      ".next",
      false,
      false,
      captureLog(),
    );

    expect(fs.readFileSync(tsconfigPath, "utf8")).toBe(content);
  });
});

describe("JSONC editing", () => {
  it("appends to a multi-line array on new lines", () => {
    const text = '{\n  "include": [\n    "a.ts"\n  ]\n}\n';
    expect(updateJsonc(text, { include: ["a.ts", "b.ts"] })).toBe(
      '{\n  "include": [\n    "a.ts",\n    "b.ts"\n  ]\n}\n',
    );
  });

  it("adds properties to an empty object", () => {
    expect(updateJsonc("{}\n", { a: 1, b: [true] })).toBe(
      '{\n  "a": 1,\n  "b": [\n    true\n  ]\n}\n',
    );
  });
});
