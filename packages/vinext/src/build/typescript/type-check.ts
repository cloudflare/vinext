/**
 * The TypeScript step of the build, as `next build` runs it.
 *
 * Ported from Next.js: packages/next/src/build/type-check.ts (startTypeChecking)
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/type-check.ts
 *
 * `typescript.ignoreBuildErrors` prints "Skipping validation of types" and
 * only completes the tsconfig. Otherwise the project is checked with its own
 * `tsc` (the default, `experimental.useTypeScriptCli`), or with the compiler
 * API in a worker thread (`useTypeScriptCli: false`). A failed check fails the
 * build after its errors are printed.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import path from "pathslash";
import type { ResolvedNextConfig } from "../../config/next-config.js";
import { formatCompileDuration } from "../duration-to-string.js";
import { createConsoleLog, paint, type TypeCheckLog } from "./log.js";
import type { TypeCheckWorkerData, TypeCheckWorkerMessage } from "./type-check-worker.js";
import {
  verifyAndRunTypeScript,
  type VerifyTypeScriptOptions,
  type VerifyTypeScriptResult,
} from "./verify-typescript-setup.js";

/**
 * vinext writes its generated route types (and next-env.d.ts points at them)
 * under `<root>/.next/types` whatever `distDir` is (typegen.ts), so that is
 * the types directory the tsconfig must include.
 */
const TYPES_DIST_DIR = ".next";

const DEFAULT_WORKER_URL = new URL("./type-check-worker.js", import.meta.url);

/**
 * The build stops here: the type check (or its setup) failed and printed why.
 * Like `next build`, which exits with code 1 at this point, the error carries
 * no stack of its own to print under those errors.
 */
export class TypeCheckFailedError extends Error {
  constructor() {
    super("Failed to type check. The errors are printed above.");
    this.name = "TypeCheckFailedError";
    this.stack = `${this.name}: ${this.message}`;
  }
}

export type StartTypeCheckingOptions = {
  root: string;
  typescript: ResolvedNextConfig["typescript"];
  appDir: string | null;
  pagesDir: string | null;
  /** The Vite config file the build loaded, left out of the check. */
  viteConfigFile?: string;
  /** The compiler-API worker script. Tests point it at a fixture. */
  workerUrl?: URL;
  log?: TypeCheckLog;
};

function runInWorker(
  workerUrl: URL,
  data: TypeCheckWorkerData,
  log: TypeCheckLog,
): Promise<VerifyTypeScriptResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: data });
    let settled = false;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      callback();
      void worker.terminate();
    };
    worker.on("message", (message: TypeCheckWorkerMessage) => {
      if (message.type === "log") {
        if (message.stream === "stdout") log.log(message.text);
        else log.error(message.text);
      } else if (message.type === "done") {
        settle(() => resolve(message.result));
      } else {
        settle(() => reject(new TypeCheckFailedError()));
      }
    });
    worker.on("error", (error) => {
      if (settled) return;
      log.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      settle(() => reject(new TypeCheckFailedError()));
    });
    worker.on("exit", (code) => {
      if (settled) return;
      log.error(`The TypeScript check worker exited with code ${code} before it finished.`);
      settle(() => reject(new TypeCheckFailedError()));
    });
  });
}

export async function startTypeChecking(options: StartTypeCheckingOptions): Promise<void> {
  const log = options.log ?? createConsoleLog();
  const ignoreTypeScriptErrors = Boolean(options.typescript.ignoreBuildErrors);
  const useTypeScriptCli = !options.typescript.useTypeScriptApi;

  if (ignoreTypeScriptErrors) log.info("Skipping validation of types");
  // Next.js shows a "Running TypeScript" spinner; without a terminal it
  // prints the line once (build/spinner.ts).
  else log.info("Running TypeScript ...");

  const verifyOptions: VerifyTypeScriptOptions = {
    dir: options.root,
    distDir: TYPES_DIST_DIR,
    cacheDir: path.join(options.root, TYPES_DIST_DIR, "cache"),
    strictRouteTypes: Boolean(options.typescript.strictRouteTypes),
    tsconfigPath: options.typescript.tsconfigPath,
    shouldRunTypeCheck: !ignoreTypeScriptErrors,
    hasAppDir: Boolean(options.appDir),
    hasPagesDir: Boolean(options.pagesDir),
    appDir: options.appDir ?? undefined,
    pagesDir: options.pagesDir ?? undefined,
    useTypeScriptCli,
    excludeFiles: options.viteConfigFile ? [options.viteConfigFile] : [],
  };

  const started = performance.now();
  const workerUrl = options.workerUrl ?? DEFAULT_WORKER_URL;
  // The compiler-API check runs in a worker so its memory is released before
  // the build continues. The tsc check is a child process already, and the
  // setup alone (ignoreBuildErrors) is cheap, so both run here. From source
  // (vinext's own tests) there is no compiled worker and the check runs here.
  const inWorker =
    verifyOptions.shouldRunTypeCheck &&
    !useTypeScriptCli &&
    fs.existsSync(fileURLToPath(workerUrl));
  if (inWorker) {
    await runInWorker(workerUrl, { options: verifyOptions, color: log.color }, log);
  } else {
    try {
      await verifyAndRunTypeScript(verifyOptions, log);
    } catch {
      // verifyAndRunTypeScript printed the error.
      throw new TypeCheckFailedError();
    }
  }

  const duration = formatCompileDuration((performance.now() - started) / 1000);
  log.log(
    `  ${paint(log.color, ["green", "bold"], "✓")} Finished TypeScript${
      ignoreTypeScriptErrors ? " config validation" : ""
    } in ${duration}`,
  );
}
