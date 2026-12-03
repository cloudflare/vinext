import { createRequire } from "node:module";
import path from "pathslash";
import { detectPackageManagerName } from "../utils/project.js";

const PARTYTOWN_PACKAGE = "@builder.io/partytown";

function canResolve(root: string, specifier: string): boolean {
  try {
    createRequire(path.join(root, "package.json")).resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

function partytownInstallCommand(root: string): string {
  // Next.js names only npm, pnpm and yarn (lib/helpers/get-pkg-manager.ts).
  const packageManager = detectPackageManagerName(root);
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
