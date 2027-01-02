/**
 * Regression test for #5439: the Next.js deploy-suite harness (scripts/e2e-deploy.sh)
 * builds with the Vite CLI and surfaces the build log tail as `cliOutput`
 * through `cleanup_on_error`. Since Vite 8.4.2 the CLI prints a failed build's
 * error with every line indented (`pad(inspect(e))` in `logStartupError`), so
 * Next.js assertions on multi-line build-error text never match.
 *
 * Expected text ported from Next.js:
 * - test/e2e/app-dir/proxy-missing-export/test-utils.ts (testInvalidProxyExport, Turbopack build)
 * - test/e2e/script-loader/partytown-missing.test.ts
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const VINEXT_CLI = path.join(REPO_ROOT, "packages/vinext/dist/cli.js");
const BUILD_ERRORS_FIXTURE = path.join(REPO_ROOT, "tests/fixtures/deploy-harness-build-errors");
const PARTYTOWN_FIXTURE = path.join(REPO_ROOT, "tests/fixtures/pages-partytown-missing");

const PROXY_ERROR_MESSAGE = `This function is what Next.js runs for every request handled by this proxy (previously called middleware).

Why this happens:
- You are migrating from \`middleware\` to \`proxy\`, but haven't updated the exported function.
- The file exists but doesn't export a function.
- The export is not a function (e.g., an object or constant).
- There's a syntax error preventing the export from being recognized.

To fix it:
- Ensure this file has either a default or "proxy" function export.

Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`;

const PARTYTOWN_ERROR_RE =
  /It looks like you're trying to use Partytown with next\/script but do not have the required package\(s\) installed.Please install Partytown by running:.*?(npm|pnpm|yarn) (install|add) (--save-dev|--dev) @builder\.io\/partytownIf you are not trying to use Partytown, please disable the experimental "nextScriptWorkers" flag in next\.config\.js\./;

// Next's own helpers generally strip ANSI; strip it here so only the
// indentation is under test.
// oxlint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");

/** Build `cwd` with `vinext build` (which hands off to the Vite CLI), like the harness, into a log file. */
function buildIntoLog(cwd: string, logFile: string, extraArgs: string[] = []): number | null {
  const fd = fs.openSync(logFile, "a");
  try {
    const result = spawnSync(process.execPath, [VINEXT_CLI, "build", ...extraArgs], {
      cwd,
      env: { ...process.env, FORCE_COLOR: "1" },
      stdio: ["ignore", fd, fd],
      timeout: 120_000,
    });
    return result.status;
  } finally {
    fs.closeSync(fd);
  }
}

/** Run the harness's real `cleanup_on_error` on a build log and return what it surfaces on stderr. */
function surfacedCliOutput(buildLog: string, cwd: string): string {
  const script = fs.readFileSync(path.join(REPO_ROOT, "scripts/e2e-deploy.sh"), "utf8");
  const cleanup = script.match(
    /(cleanup_on_error\(\) \{[\s\S]*?\n\})\n\ntrap cleanup_on_error EXIT/,
  )?.[1];
  expect(cleanup).toBeDefined();
  const stderrFile = path.join(cwd, "surfaced.stderr");
  execFileSync(
    "bash",
    [
      "-c",
      [
        "persist_debug_artifacts() { :; }",
        cleanup!,
        "DEPLOYMENT_READY=0 PID_FILE=missing.pid PORT_FILE=missing.port SERVER_LOG=missing.log DEBUG_RUN_DIR=debug",
        `cleanup_on_error 2> ${JSON.stringify(stderrFile)}`,
      ].join("\n"),
    ],
    { cwd, env: { ...process.env, BUILD_LOG: buildLog }, timeout: 10_000 },
  );
  return fs.readFileSync(stderrFile, "utf8");
}

describe("deploy harness build-error cliOutput (#5439)", () => {
  it("surfaces the proxy missing-export error as Next.js prints it", () => {
    const tempRoot = fs.mkdtempSync(path.join(REPO_ROOT, ".e2e-deploy-build-error-"));
    try {
      const buildLog = path.join(tempRoot, ".vinext-deploy-build.log");
      const status = buildIntoLog(BUILD_ERRORS_FIXTURE, buildLog);
      expect(status).not.toBe(0);
      const raw = fs.readFileSync(buildLog, "utf8");
      // vinext itself throws Next's exact text...
      expect(stripAnsi(raw)).toContain("Proxy is missing expected function export name");

      // ...but the harness's surfaced cliOutput must contain it unindented.
      const cliOutput = stripAnsi(surfacedCliOutput(buildLog, tempRoot));
      expect(cliOutput).toContain(`./proxy.ts
Error: Proxy is missing expected function export name
${PROXY_ERROR_MESSAGE}`);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      fs.rmSync(path.join(BUILD_ERRORS_FIXTURE, "dist"), { recursive: true, force: true });
      fs.rmSync(path.join(BUILD_ERRORS_FIXTURE, "next-env.d.ts"), { force: true });
    }
  }, 180_000);

  it("surfaces the Partytown setup error as Next.js prints it", () => {
    const tempRoot = fs.mkdtempSync(path.join(REPO_ROOT, ".e2e-deploy-build-error-"));
    try {
      const buildLog = path.join(tempRoot, ".vinext-deploy-build.log");
      const status = buildIntoLog(PARTYTOWN_FIXTURE, buildLog, [
        "--config",
        path.join(BUILD_ERRORS_FIXTURE, "vite.config.mjs"),
      ]);
      expect(status).not.toBe(0);
      expect(fs.readFileSync(buildLog, "utf8")).toContain(
        "It looks like you're trying to use Partytown",
      );

      const cliOutput = stripAnsi(surfacedCliOutput(buildLog, tempRoot));
      expect(cliOutput.replace(/[\n\r]/g, "")).toMatch(PARTYTOWN_ERROR_RE);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      fs.rmSync(path.join(PARTYTOWN_FIXTURE, "dist"), { recursive: true, force: true });
    }
  }, 180_000);
});
