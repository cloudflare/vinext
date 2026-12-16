import { execSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "pathslash";

const PARTYTOWN_PACKAGE = "@builder.io/partytown";

function canResolve(root: string, specifier: string): boolean {
  try {
    createRequire(path.join(root, "package.json")).resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

type PackageManager = "npm" | "pnpm" | "yarn";

/**
 * Next's getPkgManager (lib/helpers/get-pkg-manager.ts): the invoking
 * package manager's user agent, then a lockfile in the project root, then
 * whether `yarn` or `pnpm` runs, else npm.
 */
export function nextPackageManager(root: string): PackageManager {
  try {
    const userAgent = process.env.npm_config_user_agent;
    if (userAgent) {
      if (userAgent.startsWith("yarn")) return "yarn";
      if (userAgent.startsWith("pnpm")) return "pnpm";
      if (userAgent.startsWith("npm")) return "npm";
    }
    for (const [lockFile, packageManager] of [
      ["yarn.lock", "yarn"],
      ["pnpm-lock.yaml", "pnpm"],
      ["package-lock.json", "npm"],
    ] as const) {
      if (fs.existsSync(path.join(root, lockFile))) return packageManager;
    }
    try {
      execSync("yarn --version", { stdio: "ignore" });
      return "yarn";
    } catch {
      execSync("pnpm --version", { stdio: "ignore" });
      return "pnpm";
    }
  } catch {
    return "npm";
  }
}

function partytownInstallCommand(root: string): string {
  const packageManager = nextPackageManager(root);
  if (packageManager === "yarn") return "yarn add --dev";
  if (packageManager === "pnpm") return "pnpm install --save-dev";
  return "npm install --save-dev";
}

/**
 * Next.js checks that `@builder.io/partytown` is installed when
 * `experimental.nextScriptWorkers` is on, in both `next build` and `next dev`,
 * and fails with this message when it isn't (lib/verify-partytown-setup.ts).
 */
export function assertPartytownInstalled(root: string): void {
  if (
    canResolve(root, `${PARTYTOWN_PACKAGE}/package.json`) &&
    canResolve(root, PARTYTOWN_PACKAGE)
  ) {
    return;
  }

  throw new Error(
    "It looks like you're trying to use Partytown with next/script but do not have the required package(s) installed." +
      "\n\n" +
      "Please install Partytown by running:" +
      "\n\n" +
      `\t${partytownInstallCommand(root)} ${PARTYTOWN_PACKAGE}` +
      "\n\n" +
      'If you are not trying to use Partytown, please disable the experimental "nextScriptWorkers" flag in next.config.js.' +
      "\n",
  );
}
