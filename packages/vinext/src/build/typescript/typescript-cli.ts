/**
 * Locate the project's TypeScript and run its `tsc`, as `next build` does
 * with `experimental.useTypeScriptCli` (on by default since Next.js 16.4).
 *
 * Ported from Next.js: packages/next/src/lib/typescript/runTypeScriptCli.ts,
 * lib/typescript/runTypeCheckCli.ts and lib/resolve-from.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/typescript/runTypeScriptCli.ts
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import { CompileError } from "./compile-error.js";
import { paint } from "./log.js";

export type TypeScriptPackageInfo = {
  packageJsonPath: string;
  packageDir: string;
  version: string;
  /** `lib/typescript.js`, the JavaScript compiler API (TypeScript 7 has none). */
  apiPath?: string;
  tscPath?: string;
};

export type TypeCheckResult = {
  inputFilesCount?: number;
  totalFilesCount?: number;
  incremental: boolean;
};

/**
 * Resolve `moduleId` as a module in `fromDirectory` would, through its real
 * path (resolve-from, as in Next.js). Throws when it doesn't resolve.
 */
export function resolveFrom(fromDirectory: string, moduleId: string): string {
  let directory: string;
  try {
    directory = fs.realpathSync(fromDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    directory = path.resolve(fromDirectory);
  }
  return createRequire(path.join(directory, "noop.js")).resolve(moduleId);
}

export function getTypeScriptPackageInfo(baseDir: string): TypeScriptPackageInfo | null {
  let packageJsonPath: string;
  try {
    packageJsonPath = resolveFrom(baseDir, "typescript/package.json");
  } catch {
    return null;
  }
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
    version: string;
    type?: string;
    bin?: string | Record<string, string>;
  };
  const packageDir = path.dirname(packageJsonPath);
  const apiPath = path.join(packageDir, "lib", "typescript.js");
  const tscBin =
    typeof packageJson.bin === "string"
      ? packageJson.bin
      : (packageJson.bin?.tsc ??
        Object.entries(packageJson.bin ?? {}).find(([name]) => /^tsc\d+$/.test(name))?.[1]);
  const tscBinPath = tscBin ? path.resolve(packageDir, tscBin) : undefined;
  let tscPath = tscBinPath;
  if (
    tscBinPath &&
    fs.existsSync(tscBinPath) &&
    packageJson.type === "module" &&
    path.extname(tscBinPath) === ""
  ) {
    // TypeScript 7's extensionless ESM bin wrapper can't be Node's main entry
    // on every supported Node.js version; lib/tsc.js is the same CLI wrapper.
    const tscJsPath = path.join(packageDir, "lib", "tsc.js");
    if (fs.existsSync(tscJsPath)) tscPath = tscJsPath;
  }
  return {
    packageJsonPath,
    packageDir,
    version: packageJson.version,
    apiPath: fs.existsSync(apiPath) ? apiPath : undefined,
    tscPath: tscPath && fs.existsSync(tscPath) ? tscPath : undefined,
  };
}

export function hasNativeTypeScriptPreview(baseDir: string): boolean {
  try {
    resolveFrom(baseDir, "@typescript/native-preview/package.json");
    return true;
  } catch {
    return false;
  }
}

export function getTypeScriptApiMissingError(version: string, color: boolean): Error {
  return new Error(
    `TypeScript ${version} does not provide the compiler API required by Next.js. ` +
      `Set ${paint(color, "bold", "experimental.useTypeScriptCli")} back to true in your Next.js config to use the TypeScript CLI, ` +
      `or install TypeScript 6 instead.`,
  );
}

type TypeScriptCliResult = {
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

const TERMINATION_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export function runTypeScriptCli({
  cwd,
  tscPath,
  args,
  captureOutput = false,
}: {
  cwd: string;
  tscPath: string;
  args: string[];
  /** Collect stdout/stderr (for `--showConfig`) instead of forwarding them. */
  captureOutput?: boolean;
}): Promise<TypeScriptCliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tscPath, ...args], {
      cwd,
      // TypeScript 7's Node wrapper starts the native compiler synchronously
      // on older Node.js releases. A separate process group lets termination
      // reach both processes instead of orphaning the native compiler.
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // Piped stdio turns off tsc's colored, pretty diagnostics. Restore them
        // when forwarding to a terminal.
        ...(!captureOutput && process.stdout.isTTY ? { FORCE_COLOR: "1" } : undefined),
      },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    if (captureOutput) {
      child.stdout.on("data", (chunk: string) => (stdout += chunk));
      child.stderr.on("data", (chunk: string) => (stderr += chunk));
    } else {
      child.stdout.on("data", (chunk: string) => process.stdout.write(chunk));
      child.stderr.on("data", (chunk: string) => process.stderr.write(chunk));
    }

    let terminationRequested = false;
    const terminateChild = () => {
      if (terminationRequested || child.killed || child.pid === undefined) return;
      terminationRequested = true;
      // The native compiler ignores SIGTERM and SIGINT: kill the whole group,
      // whether the compiler is the child or a grandchild.
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // It exited between the lifecycle event and the kill.
        }
      }
    };
    const terminateOnExit = () => terminateChild();
    process.once("exit", terminateOnExit);
    const onSignal = () => {
      terminateChild();
      process.exit(1);
    };
    for (const signal of TERMINATION_SIGNALS) process.once(signal, onSignal);

    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      process.off("exit", terminateOnExit);
      for (const signal of TERMINATION_SIGNALS) process.off(signal, onSignal);
      settle();
    };
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code, signal) =>
      finish(() => resolve({ exitCode: code ?? 1, signal, stdout, stderr })),
    );
  });
}

async function getTypeScriptConfigurationCli(options: {
  baseDir: string;
  tsConfigPath: string;
  tscPath: string;
}): Promise<{ compilerOptions: Record<string, unknown>; files?: string[] }> {
  const result = await runTypeScriptCli({
    cwd: options.baseDir,
    tscPath: options.tscPath,
    args: ["--showConfig", "--project", options.tsConfigPath, "--pretty", "false"],
    captureOutput: true,
  });
  if (result.exitCode !== 0) {
    throw new Error([result.stdout, result.stderr].filter(Boolean).join("\n").trim());
  }
  try {
    return JSON.parse(result.stdout) as {
      compilerOptions: Record<string, unknown>;
      files?: string[];
    };
  } catch (cause) {
    throw new Error(`Could not parse output from TypeScript's --showConfig.`, { cause });
  }
}

/**
 * Type check the project with its `tsc`. tsc prints its own diagnostics; a
 * non-zero exit becomes a CompileError with no message of its own.
 */
export async function runTypeCheckCli(options: {
  baseDir: string;
  tsConfigPath: string;
  tscPath: string;
  cacheDir?: string;
  /** Root files to leave out of the check (see VerifyTypeScriptOptions.excludeFiles). */
  excludeFiles?: readonly string[];
}): Promise<TypeCheckResult> {
  const configuration = await getTypeScriptConfigurationCli(options);
  const incremental = Boolean(
    configuration.compilerOptions?.incremental || configuration.compilerOptions?.composite,
  );
  const project = projectWithoutFiles(options, configuration.files);
  // Every root file was excluded: nothing of the app to check.
  if (project === null) return { incremental };
  const args = [
    "--project",
    project,
    "--noEmit",
    "--declarationMap",
    "false",
    "--emitDeclarationOnly",
    "false",
  ];
  if (incremental && options.cacheDir) {
    args.push("--tsBuildInfoFile", path.join(options.cacheDir, ".tsbuildinfo"));
  }
  const result = await runTypeScriptCli({
    cwd: options.baseDir,
    tscPath: options.tscPath,
    args,
  });
  if (result.exitCode !== 0) throw new CompileError();
  return { incremental };
}

/**
 * Whether `fileName` is one of `excluded`, by path or by real path.
 */
export function isExcludedFile(fileName: string, excluded: readonly string[]): boolean {
  if (excluded.length === 0) return false;
  const candidates = new Set([path.resolve(fileName)]);
  try {
    candidates.add(toSlash(fs.realpathSync(fileName)));
  } catch {
    // A file tsc listed that is gone keeps its listed path.
  }
  return excluded.some((file) => {
    if (candidates.has(path.resolve(file))) return true;
    try {
      return candidates.has(toSlash(fs.realpathSync(file)));
    } catch {
      return false;
    }
  });
}

/**
 * The `--project` for the check: the project's tsconfig, or, when some of its
 * root files are excluded, a config next to the build cache that extends it
 * and lists its other root files. tsc has no flag to drop a root file, and the
 * project's `exclude` is left as the user wrote it. Null when every root file
 * is excluded.
 */
function projectWithoutFiles(
  options: {
    baseDir: string;
    tsConfigPath: string;
    cacheDir?: string;
    excludeFiles?: readonly string[];
  },
  files: string[] | undefined,
): string | null {
  const excluded = options.excludeFiles ?? [];
  if (!files || excluded.length === 0) return options.tsConfigPath;
  // --showConfig lists root files relative to the config's directory.
  const configDir = path.dirname(path.resolve(options.baseDir, options.tsConfigPath));
  const rootFiles = files.map((file) => path.resolve(configDir, file));
  const kept = rootFiles.filter((file) => !isExcludedFile(file, excluded));
  if (kept.length === rootFiles.length) return options.tsConfigPath;
  if (kept.length === 0) return null;

  const outDir = options.cacheDir ?? path.join(options.baseDir, ".next", "cache");
  const derivedPath = path.join(outDir, "tsconfig.type-check.json");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    derivedPath,
    JSON.stringify(
      {
        extends: path.resolve(options.baseDir, options.tsConfigPath),
        files: kept,
        include: [],
      },
      null,
      2,
    ) + "\n",
  );
  return derivedPath;
}
