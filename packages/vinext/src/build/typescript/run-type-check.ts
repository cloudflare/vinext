/**
 * Type check the project through the TypeScript compiler API, the checker
 * `next build` uses with `experimental.useTypeScriptCli: false`.
 *
 * Ported from Next.js: packages/next/src/lib/typescript/runTypeCheck.ts and
 * lib/typescript/getTypeScriptConfiguration.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/typescript/runTypeCheck.ts
 */
import os from "node:os";
import path from "pathslash";
import { CompileError } from "./compile-error.js";
import { getFormattedDiagnostic } from "./diagnostic-formatter.js";
import { paint, type TypeCheckLog } from "./log.js";
import { getRequiredConfiguration } from "./tsconfig-defaults.js";
import { isExcludedFile, type TypeCheckResult } from "./typescript-cli.js";
import type {
  CompilerOptions,
  ParsedCommandLine,
  TypeScriptApi,
  TypeScriptDiagnostic,
  TypeScriptProgram,
} from "./typescript-api.js";

export function getTypeScriptConfiguration(
  typescript: TypeScriptApi,
  tsConfigPath: string,
  color: boolean,
): ParsedCommandLine {
  try {
    const formatDiagnosticsHost = {
      getCanonicalFileName: (fileName: string) => fileName,
      getCurrentDirectory: () => typescript.sys.getCurrentDirectory(),
      getNewLine: () => os.EOL,
    };
    const { config, error } = typescript.readConfigFile(tsConfigPath, (fileName) =>
      typescript.sys.readFile(fileName),
    );
    if (error) throw new Error(typescript.formatDiagnostic(error, formatDiagnosticsHost));

    const result = typescript.parseJsonConfigFileContent(
      config,
      typescript.sys,
      path.dirname(tsConfigPath),
    );
    // "No inputs were found in config file" is not an error for Next.js.
    result.errors = (result.errors ?? []).filter(({ code }) => code !== 18003);
    if (result.errors.length) {
      throw new Error(typescript.formatDiagnostic(result.errors[0], formatDiagnosticsHost));
    }
    return result;
  } catch (error) {
    if (error instanceof Error && error.name === "SyntaxError") {
      throw new Error(
        paint(
          color,
          "bold",
          "Could not parse" +
            paint(color, "cyan", "tsconfig.json") +
            "." +
            " Please make sure it contains syntactically correct JSON.",
        ) +
          "\n" +
          error.message,
      );
    }
    throw error;
  }
}

/**
 * The type definitions `next dev` generates. A build skips them so stale dev
 * routes can't fail it (lib/typescript/type-paths.ts, getDevTypesPath).
 */
function getDevTypesPath(baseDir: string, distDir: string): string | null {
  if (process.env.NODE_ENV === "development") return null;
  return path.join(baseDir, distDir, "dev", "types");
}

// **/__(tests|mocks)__/** and **/*.(spec|test).*
const IGNORED_FILE_RE = new RegExp(
  [/[\\/]__(?:tests|mocks)__[\\/]/, /(?<=[\\/.])(?:spec|test)\.[^\\/]+$/]
    .map((re) => re.source)
    .join("|"),
);

export async function runTypeCheck(options: {
  typescript: TypeScriptApi;
  baseDir: string;
  distDir: string;
  tsConfigPath: string;
  cacheDir?: string;
  isAppDirEnabled: boolean;
  log: TypeCheckLog;
  /** Root files to leave out of the check (see VerifyTypeScriptOptions.excludeFiles). */
  excludeFiles?: readonly string[];
}): Promise<TypeCheckResult> {
  const { typescript, baseDir, distDir, cacheDir, log } = options;
  const effectiveConfiguration = getTypeScriptConfiguration(
    typescript,
    options.tsConfigPath,
    log.color,
  );

  let fileNames = effectiveConfiguration.fileNames;
  const devTypesDir = getDevTypesPath(baseDir, distDir);
  if (devTypesDir) fileNames = fileNames.filter((fileName) => !fileName.startsWith(devTypesDir));
  const excludeFiles = options.excludeFiles ?? [];
  if (excludeFiles.length > 0) {
    fileNames = fileNames.filter((fileName) => !isExcludedFile(fileName, excludeFiles));
  }
  if (fileNames.length < 1) return { inputFilesCount: 0, totalFilesCount: 0, incremental: false };

  const compilerOptions: CompilerOptions = {
    ...getRequiredConfiguration(typescript),
    ...effectiveConfiguration.options,
    declarationMap: false,
    emitDeclarationOnly: false,
    noEmit: true,
  };

  let program: TypeScriptProgram;
  let incremental = false;
  if ((compilerOptions.incremental || compilerOptions.composite) && cacheDir) {
    if (compilerOptions.composite) {
      log.warn(
        "TypeScript project references are not fully supported. Attempting to build in incremental mode.",
      );
    }
    incremental = true;
    program = typescript.createIncrementalProgram({
      rootNames: fileNames,
      options: {
        ...compilerOptions,
        composite: false,
        incremental: true,
        tsBuildInfoFile: path.join(cacheDir, ".tsbuildinfo"),
      },
    });
  } else {
    program = typescript.createProgram(fileNames, compilerOptions);
  }

  const result = program.emit();
  const allDiagnostics: TypeScriptDiagnostic[] = typescript
    .getPreEmitDiagnostics(program)
    .concat(result.diagnostics)
    .filter((diagnostic) => !(diagnostic.file && IGNORED_FILE_RE.test(diagnostic.file.fileName)));

  const isError = (diagnostic: TypeScriptDiagnostic) =>
    diagnostic.category === typescript.DiagnosticCategory.Error;
  // A diagnostic in a file points at code; prefer it over a global one.
  const firstError =
    allDiagnostics.find((diagnostic) => isError(diagnostic) && Boolean(diagnostic.file)) ??
    allDiagnostics.find(isError);
  const format = (diagnostic: TypeScriptDiagnostic) =>
    getFormattedDiagnostic(
      typescript,
      baseDir,
      distDir,
      diagnostic,
      options.isAppDirEnabled,
      log.color,
    );

  // Next.js's own test mode prints every error, not just the first.
  if (process.env.__NEXT_TEST_MODE && firstError) {
    const allErrors = allDiagnostics.filter(isError).map((d) => "[Test Mode] " + format(d));
    log.error(
      "\n\n===== TS errors =====\n\n" + allErrors.join("\n\n") + "\n\n===== TS errors =====\n\n",
    );
  }

  if (firstError) throw new CompileError(format(firstError));

  return {
    inputFilesCount: fileNames.length,
    totalFilesCount: program.getSourceFiles().length,
    incremental,
  };
}
