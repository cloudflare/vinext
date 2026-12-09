/**
 * The compiler options and `include`/`exclude` defaults `next build` writes
 * into the project's tsconfig before it type checks.
 *
 * Ported from Next.js: packages/next/src/lib/typescript/writeConfigurationDefaults.ts
 * and lib/typescript/type-paths.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/typescript/writeConfigurationDefaults.ts
 */
import fs from "node:fs";
import os from "node:os";
import { parseJsonc, updateJsonc, type JsoncValue } from "./jsonc.js";
import { paint, type TypeCheckLog } from "./log.js";
import type { CompilerOptions, TypeScriptApi } from "./typescript-api.js";

type DesiredCompilerOption =
  | { suggested: JsoncValue; reason?: string }
  | {
      parsedValue?: string;
      parsedValues?: Array<string | false>;
      value: JsoncValue;
      reason: string;
    };

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;

/** `semver.gte(version, minimum)` for the plain `x.y.z` minimums used here. */
export function isTypeScriptVersionAtLeast(version: string, minimum: string): boolean {
  const match = SEMVER_RE.exec(version);
  const min = SEMVER_RE.exec(minimum);
  if (!match || !min) return false;
  for (let i = 1; i <= 3; i++) {
    const a = Number(match[i]);
    const b = Number(min[i]);
    if (a !== b) return a > b;
  }
  // A prerelease of the minimum sorts before it.
  return match[4] === undefined;
}

type UserTsConfig = {
  compilerOptions?: Record<string, JsoncValue>;
  include?: JsoncValue;
  exclude?: JsoncValue;
  plugins?: JsoncValue;
  [key: string]: JsoncValue | undefined;
};

function getDesiredCompilerOptions(
  typescriptVersion: string,
  userTsConfig?: UserTsConfig,
): Record<string, DesiredCompilerOption> {
  const configuredModule =
    typeof userTsConfig?.compilerOptions?.module === "string"
      ? userTsConfig.compilerOptions.module.toLowerCase()
      : undefined;
  const preferBundlerResolution =
    isTypeScriptVersionAtLeast(typescriptVersion, "5.0.0") &&
    configuredModule !== "commonjs" &&
    configuredModule !== "amd";
  const supportsPreserve = isTypeScriptVersionAtLeast(typescriptVersion, "5.4.0");

  return {
    target: {
      suggested: "ES2017",
      reason: "For top-level `await`. Note: Next.js only polyfills for the esmodules target.",
    },
    // Suggested values are set only when the user's tsconfig doesn't have them.
    lib: { suggested: ["dom", "dom.iterable", "esnext"] },
    allowJs: { suggested: true },
    skipLibCheck: { suggested: true },
    strict: { suggested: false },
    noEmit: { suggested: true },
    incremental: { suggested: true },

    // Required values; `parsedValue` matches what parseJsonConfigFileContent
    // returns, and `parsedValues` lists every value that also works.
    module: {
      parsedValue: "esnext",
      parsedValues: [
        supportsPreserve && "preserve",
        "es2020",
        "esnext",
        "commonjs",
        "amd",
        "nodenext",
        "node16",
      ],
      value: "esnext",
      reason: "for dynamic import() support",
    },
    // `module: preserve` (TypeScript 5.4) implies bundler resolution,
    // esModuleInterop and resolveJsonModule.
    ...(supportsPreserve && configuredModule === "preserve"
      ? {}
      : {
          esModuleInterop: { value: true, reason: "requirement for SWC / babel" },
          moduleResolution: {
            parsedValue: preferBundlerResolution ? "bundler" : "node",
            parsedValues: preferBundlerResolution
              ? ["node16", "nodenext", "bundler"]
              : ["node", "node12", "node16", "nodenext"],
            value: preferBundlerResolution ? "bundler" : "node",
            reason: preferBundlerResolution
              ? "to match modern bundler resolution"
              : "to match webpack resolution",
          },
          resolveJsonModule: { value: true, reason: "to match webpack resolution" },
        }),
    ...(userTsConfig?.compilerOptions?.verbatimModuleSyntax === true
      ? {}
      : { isolatedModules: { value: true, reason: "requirement for SWC / Babel" } }),
    jsx: {
      parsedValue: "react-jsx",
      value: "react-jsx",
      reason: "next.js uses the React automatic runtime",
    },
  };
}

/** The required options, as compiler enum values, laid over the user's for the check. */
export function getRequiredConfiguration(typescript: TypeScriptApi): CompilerOptions {
  const result: CompilerOptions = {};
  const desired = getDesiredCompilerOptions(typescript.version);
  for (const [optionKey, option] of Object.entries(desired)) {
    if (!("value" in option)) continue;
    const value = option.parsedValue ?? option.value;
    if (optionKey === "module" && typeof value === "string") {
      const moduleMap: Record<string, number | undefined> = {
        esnext: typescript.ModuleKind.ESNext,
        es2020: typescript.ModuleKind.ES2020,
        preserve: typescript.ModuleKind.Preserve,
        nodenext: typescript.ModuleKind.NodeNext,
        node16: typescript.ModuleKind.Node16,
        commonjs: typescript.ModuleKind.CommonJS,
        amd: typescript.ModuleKind.AMD,
      };
      result[optionKey] = moduleMap[value.toLowerCase()] ?? value;
    } else if (optionKey === "moduleResolution" && typeof value === "string") {
      const kinds = typescript.ModuleResolutionKind;
      const moduleResolutionMap: Record<string, number | undefined> = {
        bundler: kinds.Bundler,
        node16: kinds.Node16,
        nodenext: kinds.NodeNext,
        node12: kinds.Node12,
        node: kinds.Node10 ?? kinds.NodeJs,
      };
      result[optionKey] = moduleResolutionMap[value.toLowerCase()] ?? value;
    } else if (optionKey === "jsx" && typeof value === "string") {
      const jsxMap: Record<string, number> = { "react-jsx": typescript.JsxEmit.ReactJSX };
      result[optionKey] = jsxMap[value.toLowerCase()] ?? value;
    } else {
      result[optionKey] = value;
    }
  }
  return result;
}

/**
 * The tsconfig `include` globs for the generated route types. Next.js lists
 * both its build and dev type directories so switching between `next dev`
 * and `next build` doesn't rewrite the tsconfig (lib/typescript/type-paths.ts).
 */
export function getTypeDefinitionGlobPatterns(distDir: string): string[] {
  const distDirPosix = distDir.replaceAll("\\", "/");
  const patterns = [
    `${distDirPosix}/types/**/*.ts`,
    process.env.NODE_ENV === "development"
      ? `${distDirPosix.replace(/\/dev$/, "")}/types/**/*.ts`
      : `${distDirPosix}/dev/types/**/*.ts`,
  ];
  return patterns.sort((a, b) => a.length - b.length);
}

/**
 * Create or complete the project's tsconfig like `next build`: suggested
 * options the user hasn't set, required options with a value Next.js can't
 * compile with, the default `include`/`exclude`, and the `next` TypeScript
 * plugin for the App Router. A tsconfig that `extends` or has `references`
 * is left alone.
 */
// Next.js: lib/typescript/writeConfigurationDefaults.ts, localDevTestFilesExcludeAction.
const LOCAL_DEV_TEST_FILE_EXCLUDES = ["**/*.test.ts", "**/*.test.tsx"];
const LOCAL_DEV_TEST_FILES_EXCLUDE_ACTION = "NEXT_PRIVATE_LOCAL_DEV_TEST_FILES_EXCLUDE";

/** An option's value as the message prints it: an array joined, as Next.js's template does. */
function formatOptionValue(value: JsoncValue): string {
  if (Array.isArray(value)) return value.map(formatOptionValue).join(",");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function writeConfigurationDefaults(
  typescriptVersion: string,
  tsConfigPath: string,
  isFirstTimeSetup: boolean,
  hasAppDir: boolean,
  distDir: string,
  hasPagesDir: boolean,
  strictRouteTypes: boolean,
  log: TypeCheckLog,
): void {
  if (isFirstTimeSetup) fs.writeFileSync(tsConfigPath, "{}" + os.EOL);

  const userTsConfigContent = fs.readFileSync(tsConfigPath, "utf8");
  const parsed = parseJsonc(userTsConfigContent);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  // Changes are made to a copy; the file is then edited in place so the
  // user's comments and formatting stay (Next.js uses comment-json for this).
  const userTsConfig = structuredClone(parsed) as UserTsConfig;

  // Bail automatic setup when the user has extended or referenced another config.
  if ("extends" in userTsConfig || "references" in userTsConfig) return;

  if (
    typeof userTsConfig.compilerOptions !== "object" ||
    userTsConfig.compilerOptions === null ||
    Array.isArray(userTsConfig.compilerOptions)
  ) {
    userTsConfig.compilerOptions = {};
    isFirstTimeSetup = true;
  }
  const compilerOptions = userTsConfig.compilerOptions;
  const { color } = log;
  const cyan = (text: string) => paint(color, "cyan", text);
  const bold = (text: string) => paint(color, "bold", text);

  const suggestedActions: string[] = [];
  const requiredActions: string[] = [];
  const desired = getDesiredCompilerOptions(typescriptVersion, userTsConfig);
  for (const [optionKey, check] of Object.entries(desired)) {
    if ("suggested" in check) {
      if (!(optionKey in compilerOptions)) {
        compilerOptions[optionKey] = check.suggested;
        suggestedActions.push(
          cyan(optionKey) +
            " was set to " +
            bold(formatOptionValue(check.suggested)) +
            (check.reason ? ` (${check.reason})` : ""),
        );
      }
      continue;
    }
    let existingValue = compilerOptions[optionKey];
    if (typeof existingValue === "string") existingValue = existingValue.toLowerCase();
    const shouldWriteRequiredValue = check.parsedValues
      ? !check.parsedValues.includes(existingValue as string)
      : check.parsedValue
        ? check.parsedValue !== existingValue
        : check.value !== existingValue;
    if (shouldWriteRequiredValue) {
      compilerOptions[optionKey] = check.value;
      requiredActions.push(
        cyan(optionKey) +
          " was set to " +
          bold(formatOptionValue(check.value)) +
          ` (${check.reason})`,
      );
    }
  }

  const nextTypes = getTypeDefinitionGlobPatterns(distDir);
  if (!("include" in userTsConfig)) {
    const defaultInclude =
      hasAppDir && !strictRouteTypes
        ? ["next-env.d.ts", ...nextTypes, "**/*.mts", "**/*.ts", "**/*.tsx"]
        : ["next-env.d.ts", "**/*.mts", "**/*.ts", "**/*.tsx"];
    userTsConfig.include = defaultInclude;
    suggestedActions.push(
      cyan("include") +
        " was set to [" +
        bold(defaultInclude.map((type) => `'${type}'`).join(", ")) +
        "]",
    );
  } else if (hasAppDir && !strictRouteTypes) {
    const include = Array.isArray(userTsConfig.include) ? userTsConfig.include : [];
    const missing = nextTypes.filter((type) => !include.includes(type));
    if (missing.length > 0) {
      userTsConfig.include = [...include, ...missing];
      for (const item of missing) {
        suggestedActions.push(cyan("include") + " was updated to add " + bold(`'${item}'`));
      }
    }
  }

  // Enable the Next.js TypeScript plugin. (Next.js's message for a tsconfig
  // that `extends` another one can't be reached: such a config bailed above.)
  if (hasAppDir) {
    const pluginEntries = [
      ...(Array.isArray(userTsConfig.plugins) ? userTsConfig.plugins : []),
      ...(Array.isArray(compilerOptions.plugins) ? compilerOptions.plugins : []),
    ];
    const hasNextPlugin = pluginEntries.some(
      (plugin) =>
        typeof plugin === "object" &&
        plugin !== null &&
        !Array.isArray(plugin) &&
        plugin.name === "next",
    );
    if (!hasNextPlugin) {
      const plugins = Array.isArray(compilerOptions.plugins) ? compilerOptions.plugins : [];
      compilerOptions.plugins = [...plugins, { name: "next" }];
      suggestedActions.push(cyan("plugins") + " was updated to add " + bold(`{ name: 'next' }`));
    }

    // A hybrid app with `strict` off gets `strictNullChecks`.
    if (hasPagesDir && !compilerOptions.strict && !("strictNullChecks" in compilerOptions)) {
      compilerOptions.strictNullChecks = true;
      suggestedActions.push(cyan("strictNullChecks") + " was set to " + bold("true"));
    }
  }

  if (!("exclude" in userTsConfig)) {
    userTsConfig.exclude = ["node_modules"];
    suggestedActions.push(cyan("exclude") + " was set to " + bold(`['node_modules']`));
  }

  // Next.js's own test harness sets NEXT_PRIVATE_LOCAL_DEV for a fixture
  // copied from its repo (test/lib/next-modes/next-deploy.ts and
  // next-start.ts), which copies the fixture's `*.test.ts` along with it.
  // Those files type-check against Jest globals the app doesn't install, so
  // Next.js leaves them out of the app's tsconfig; the TypeScript CLI check
  // `next build` runs by default would otherwise fail on them.
  const exclude = userTsConfig.exclude;
  if (process.env.NEXT_PRIVATE_LOCAL_DEV && Array.isArray(exclude)) {
    const missing = LOCAL_DEV_TEST_FILE_EXCLUDES.filter((glob) => !exclude.includes(glob));
    if (missing.length > 0) {
      userTsConfig.exclude = [...exclude, ...missing];
      requiredActions.push(LOCAL_DEV_TEST_FILES_EXCLUDE_ACTION);
    }
  }

  if (suggestedActions.length < 1 && requiredActions.length < 1) return;

  fs.writeFileSync(
    tsConfigPath,
    updateJsonc(userTsConfigContent, userTsConfig as unknown as JsoncValue),
  );

  log.info("");
  if (isFirstTimeSetup) {
    log.info(
      `We detected TypeScript in your project and created a ${cyan("tsconfig.json")} file for you.`,
    );
    return;
  }

  log.info(
    `We detected TypeScript in your project and reconfigured your ${cyan("tsconfig.json")} file for you.${
      compilerOptions.strict ? "" : ` Strict-mode is set to ${cyan("false")} by default.`
    }`,
  );
  if (suggestedActions.length) {
    log.info(
      `The following suggested values were added to your ${cyan("tsconfig.json")}. These values ${cyan(
        "can be changed",
      )} to fit your project's needs:\n`,
    );
    for (const action of suggestedActions) log.info(`\t- ${action}`);
    log.info("");
  }
  // The harness-only exclude is not reported to the user.
  const requiredActionsToBeLogged = process.env.NEXT_PRIVATE_LOCAL_DEV
    ? requiredActions.filter((action) => action !== LOCAL_DEV_TEST_FILES_EXCLUDE_ACTION)
    : requiredActions;
  if (requiredActionsToBeLogged.length) {
    log.info(
      `The following ${paint(color, "white", "mandatory changes")} were made to your ${cyan(
        "tsconfig.json",
      )}:\n`,
    );
    for (const action of requiredActionsToBeLogged) log.info(`\t- ${action}`);
    log.info("");
  }
}
