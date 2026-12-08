import { styleText } from "node:util";

/**
 * Next.js's warning for a NODE_ENV that is not one of its standard values, or
 * that does not fit the command.
 *
 * Ported from Next.js: packages/next/src/lib/constants.ts (NON_STANDARD_NODE_ENV)
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/constants.ts
 */
export const NON_STANDARD_NODE_ENV = `You are using a non-standard "NODE_ENV" value in your environment. This creates inconsistencies in the project and is strongly advised against. Read more: https://nextjs.org/docs/messages/non-standard-node-env`;

const STANDARD_NODE_ENVS = ["production", "development", "test"];

/**
 * Whether Next.js warns about the NODE_ENV the user set before running a
 * command. `next` checks it before it fills in the command's default (so an
 * unset NODE_ENV never warns): any value other than production, development
 * or test warns for every command, and a standard value warns where it
 * contradicts the command, `development` for `build` and `start`, `production`
 * for `dev`. `test` never warns.
 *
 * Ported from Next.js: the `preAction` hook in packages/next/src/bin/next.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/bin/next.ts
 */
export function shouldWarnNonStandardNodeEnv(
  command: string,
  nodeEnv: string | undefined,
): boolean {
  if (!nodeEnv) return false;
  if (!STANDARD_NODE_ENVS.includes(nodeEnv)) return true;
  const contradictingCommands =
    nodeEnv === "development" ? ["start", "build"] : nodeEnv === "production" ? ["dev"] : [];
  return contradictingCommands.includes(command);
}

/** Format a warning like Next.js's `Log.warn` (build/output/log.ts): a bold yellow `⚠` prefix. */
export function formatNonStandardNodeEnvWarning(): string {
  return `${styleText(["yellow", "bold"], "⚠", { stream: process.stderr })} ${NON_STANDARD_NODE_ENV}`;
}

/**
 * Print Next.js's NON_STANDARD_NODE_ENV warning for `command` when the
 * NODE_ENV the user set calls for it. Call it before any default NODE_ENV is
 * filled in for the command.
 */
export function warnNonStandardNodeEnv(
  command: string,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  if (shouldWarnNonStandardNodeEnv(command, nodeEnv)) {
    console.warn(formatNonStandardNodeEnvWarning());
  }
}
