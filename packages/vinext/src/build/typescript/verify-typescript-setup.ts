/**
 * The TypeScript step of `next build`: detect a TypeScript project, check its
 * TypeScript and `@types` packages, complete its tsconfig, then type check it
 * with `tsc` (the default) or the compiler API.
 *
 * Ported from Next.js: packages/next/src/lib/verify-typescript-setup.ts,
 * lib/typescript/getTypeScriptIntent.ts, lib/has-necessary-dependencies.ts
 * and lib/typescript/missingDependencyError.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/verify-typescript-setup.ts
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "pathslash";
import { detectPackageManagerName } from "../../utils/project.js";
import { hasTypeScriptFile } from "../verify-typescript-version.js";
import { CompileError } from "./compile-error.js";
import { paint, type TypeCheckLog } from "./log.js";
import { runTypeCheck } from "./run-type-check.js";
import { writeConfigurationDefaults } from "./tsconfig-defaults.js";
import {
  getTypeScriptApiMissingError,
  getTypeScriptPackageInfo,
  hasNativeTypeScriptPreview,
  resolveFrom,
  runTypeCheckCli,
  type TypeCheckResult,
} from "./typescript-cli.js";
import type { TypeScriptApi } from "./typescript-api.js";

export type VerifyTypeScriptOptions = {
  dir: string;
  /** Where the generated route types live, relative to `dir`. */
  distDir: string;
  cacheDir?: string;
  strictRouteTypes: boolean;
  /** `typescript.tsconfigPath`, relative to `dir`. */
  tsconfigPath: string | undefined;
  shouldRunTypeCheck: boolean;
  hasAppDir: boolean;
  hasPagesDir: boolean;
  appDir?: string;
  pagesDir?: string;
  /** `experimental.useTypeScriptCli`: check with `tsc` instead of the compiler API. */
  useTypeScriptCli: boolean;
  /**
   * Root files the check leaves out: the Vite config file. `next build`
   * checks the files of a Next.js app, and the same app built by Next.js has
   * no Vite config, which vinext adds and Vite loads without type checking.
   * A file the app imports is still checked through that import.
   */
  excludeFiles?: string[];
};

export type VerifyTypeScriptResult = {
  result?: TypeCheckResult;
  version: string | null;
  typeCheckMode: "typescript-api" | "typescript-cli";
};

type MissingDependency = {
  file: string;
  pkg: string;
  /** Package specifier to install when it differs from `pkg`. */
  install?: string;
};

const typescriptApiPackage: MissingDependency = {
  file: "typescript/lib/typescript.js",
  pkg: "typescript",
  install: "typescript@^6.0.0",
};

// The CLI path comes from the package's bin metadata later, since an aliased
// TypeScript package may rename it.
const typescriptCliPackage: MissingDependency = {
  file: "typescript/package.json",
  pkg: "typescript",
};

const requiredTypePackages: MissingDependency[] = [
  { file: "@types/react/index.d.ts", pkg: "@types/react" },
  { file: "@types/node/index.d.ts", pkg: "@types/node" },
];

/**
 * Next.js turns TypeScript on for a project with a tsconfig, or with a `.ts`
 * or `.tsx` file in `app/` or `pages/`. A missing or empty tsconfig is a
 * first-time setup, which creates it.
 */
function getTypeScriptIntent(
  baseDir: string,
  intentDirs: string[],
  tsconfigPath: string,
): { firstTimeSetup: boolean } | false {
  const resolvedTsConfigPath = path.join(baseDir, tsconfigPath);
  if (fs.existsSync(resolvedTsConfigPath)) {
    const content = fs.readFileSync(resolvedTsConfigPath, "utf8").trim();
    return { firstTimeSetup: content === "" || content === "{}" };
  }
  return intentDirs.some((dir) => hasTypeScriptFile(dir)) ? { firstTimeSetup: true } : false;
}

/**
 * The packages that don't resolve from `baseDir`. Each package's
 * `package.json` must resolve, and the file it names must exist next to it
 * (`exportsRestrict: true` in Next.js, which all of these use).
 */
function findMissingDependencies(
  baseDir: string,
  requiredPackages: MissingDependency[],
): MissingDependency[] {
  return requiredPackages.filter((dependency) => {
    try {
      const packageJsonPath = fs.realpathSync(
        resolveFrom(baseDir, `${dependency.pkg}/package.json`),
      );
      const fileToVerify = path.relative(dependency.pkg, dependency.file);
      return (
        fileToVerify !== "" &&
        !fs.existsSync(path.join(path.dirname(packageJsonPath), fileToVerify))
      );
    } catch {
      return true;
    }
  });
}

function getOxfordCommaList(items: string[]): string {
  return items
    .map(
      (item, index, { length }) =>
        (index > 0 ? (index === length - 1 ? (length > 2 ? ", and " : " and ") : ", ") : "") + item,
    )
    .join("");
}

function missingDependenciesError(
  dir: string,
  missingPackages: MissingDependency[],
  color: boolean,
): Error {
  const bold = (text: string) => paint(color, "bold", text);
  const cyan = (text: string) => paint(color, "cyan", text);
  const packagesHuman = getOxfordCommaList(missingPackages.map((p) => p.pkg));
  const packagesCli = missingPackages.map((p) => p.install ?? p.pkg).join(" ");
  const packageManager = detectPackageManagerName(dir);
  const installCommand =
    packageManager === "yarn"
      ? "yarn add --dev"
      : packageManager === "pnpm"
        ? "pnpm install --save-dev"
        : "npm install --save-dev";
  return new Error(
    paint(
      color,
      ["red", "bold"],
      `It looks like you're trying to use TypeScript but do not have the required package(s) installed.`,
    ) +
      "\n\n" +
      bold(`Please install ${bold(packagesHuman)} by running:`) +
      "\n\n" +
      `\t${bold(cyan(`${installCommand} ${packagesCli}`))}` +
      "\n\n" +
      bold(
        "If you are not trying to use TypeScript, please remove the " +
          cyan("tsconfig.json") +
          " file from your package root (and any TypeScript files in your app and pages directories).",
      ) +
      "\n",
  );
}

export async function verifyAndRunTypeScript(
  options: VerifyTypeScriptOptions,
  log: TypeCheckLog,
): Promise<VerifyTypeScriptResult> {
  const { dir, useTypeScriptCli } = options;
  const tsConfigFileName = options.tsconfigPath || "tsconfig.json";
  const resolvedTsConfigPath = path.join(dir, tsConfigFileName);
  const typeCheckMode = useTypeScriptCli ? "typescript-cli" : "typescript-api";
  const intentDirs = [options.pagesDir, options.appDir].filter((d): d is string => Boolean(d));

  try {
    const intent = getTypeScriptIntent(dir, intentDirs, tsConfigFileName);
    if (!intent) return { version: null, typeCheckMode };

    const hasNativePreview = hasNativeTypeScriptPreview(dir);
    const installedTypeScript = getTypeScriptPackageInfo(dir);
    if (
      !useTypeScriptCli &&
      !hasNativePreview &&
      installedTypeScript &&
      !installedTypeScript.apiPath
    ) {
      throw getTypeScriptApiMissingError(installedTypeScript.version, log.color);
    }

    const requiredPackages = [
      useTypeScriptCli ? typescriptCliPackage : typescriptApiPackage,
      ...requiredTypePackages,
    ];
    let missing = findMissingDependencies(dir, requiredPackages);

    // With @typescript/native-preview as the compiler, a missing `typescript`
    // package only turns off the type check.
    if (!useTypeScriptCli && hasNativePreview && missing.length > 0) {
      if (missing.length === 1 && missing[0].pkg === "typescript") {
        log.info(
          `Detected ${paint(log.color, "bold", "@typescript/native-preview")} as TypeScript compiler. ` +
            `Some Next.js TypeScript features (like type checking during build) require the standard ${paint(
              log.color,
              "bold",
              "typescript",
            )} package.`,
        );
        return { version: null, typeCheckMode };
      }
      const withoutTypeScript = missing.filter((dependency) => dependency.pkg !== "typescript");
      if (withoutTypeScript.length > 0) missing = withoutTypeScript;
    }

    // Next.js installs missing packages outside CI and fails inside it.
    // vinext never installs during a build (as with its React version check),
    // so it always fails with the command to run.
    if (missing.length > 0) throw missingDependenciesError(dir, missing, log.color);

    const typeScriptPackage = getTypeScriptPackageInfo(dir);
    const typeScriptPath = useTypeScriptCli
      ? typeScriptPackage?.tscPath
      : typeScriptPackage?.apiPath;
    if (!typeScriptPackage || !typeScriptPath) {
      throw missingDependenciesError(
        dir,
        [useTypeScriptCli ? typescriptCliPackage : typescriptApiPackage],
        log.color,
      );
    }

    // The "Minimum recommended TypeScript version" warning Next.js prints here
    // is printed by the vinext plugin when the build starts (index.ts, with
    // getTypeScriptVersionWarning), so it isn't repeated.

    writeConfigurationDefaults(
      typeScriptPackage.version,
      resolvedTsConfigPath,
      intent.firstTimeSetup,
      options.hasAppDir,
      options.distDir,
      options.hasPagesDir,
      options.strictRouteTypes,
      log,
    );
    // next-env.d.ts is written with the route types when the build starts
    // (writeRouteTypes in index.ts), before this step.

    let result: TypeCheckResult | undefined;
    if (options.shouldRunTypeCheck) {
      if (useTypeScriptCli) {
        result = await runTypeCheckCli({
          baseDir: dir,
          tsConfigPath: resolvedTsConfigPath,
          tscPath: typeScriptPath,
          cacheDir: options.cacheDir,
          excludeFiles: options.excludeFiles,
        });
      } else {
        const typescript = createRequire(import.meta.url)(typeScriptPath) as TypeScriptApi;
        result = await runTypeCheck({
          typescript,
          baseDir: dir,
          distDir: options.distDir,
          tsConfigPath: resolvedTsConfigPath,
          cacheDir: options.cacheDir,
          isAppDirEnabled: options.hasAppDir,
          log,
          excludeFiles: options.excludeFiles,
        });
      }
    }
    return { result, version: typeScriptPackage.version, typeCheckMode };
  } catch (error) {
    // Print the user-facing message here; the caller only fails the build.
    if (error instanceof CompileError) {
      // The checker already printed its diagnostics (tsc), or they are the message.
      log.error(paint(log.color, "red", "Failed to type check.\n"));
      if (error.message) log.error(error.message);
    } else if (error instanceof Error) {
      log.error(error.message);
    } else {
      log.error(String(error));
    }
    throw error;
  }
}
