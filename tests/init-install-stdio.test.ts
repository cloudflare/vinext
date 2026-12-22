/**
 * When `vinext init` (and so `create-vinext-app`) installs dependencies, the
 * package manager's output is piped (so a pnpm build-approval failure can be
 * read from it) and forwarded to the terminal. The package manager then can't
 * see the terminal itself, so when vinext's stdout is a color terminal it is
 * told through FORCE_COLOR, and keeps printing colors.
 *
 * The fixture's `bin/pnpm` is a stand-in that records the FORCE_COLOR it got.
 * These tests run init with its real install runner (no `_exec` override).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { init } from "../packages/vinext/src/init.js";

const fixtureDir = path.resolve(import.meta.dirname, "fixtures/init-install-stdio");
const fakeBinDir = path.join(fixtureDir, "bin");

type FakePnpmCall = { args: string[]; forceColor: string | null };

let tmpDir: string;
let logFile: string;
let output: string[];
let forwarded: string[];
const originalPath = process.env.PATH;
const originalForceColor = process.env.FORCE_COLOR;
const stdoutDescriptors = {
  isTTY: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
  getColorDepth: Object.getOwnPropertyDescriptor(process.stdout, "getColorDepth"),
};

function readCalls(): FakePnpmCall[] {
  return fs
    .readFileSync(logFile, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as FakePnpmCall);
}

function installCalls(): FakePnpmCall[] {
  const installs = readCalls().filter((call) => call.args[0] === "add");
  expect(installs.length).toBeGreaterThan(0);
  return installs;
}

function runInit() {
  return init({
    root: path.join(tmpDir, "project"),
    skipCheck: true,
    skipCssModules: true,
    platform: "node",
  });
}

/** Make vinext's stdout look like a terminal with the given color depth. */
function stdoutIsTerminal(colorDepth: number) {
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "getColorDepth", {
    value: () => colorDepth,
    configurable: true,
  });
}

function restoreStdout() {
  for (const [key, descriptor] of Object.entries(stdoutDescriptors)) {
    if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
    else delete (process.stdout as unknown as Record<string, unknown>)[key];
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-init-stdio-"));
  fs.cpSync(path.join(fixtureDir, "project"), path.join(tmpDir, "project"), { recursive: true });
  logFile = path.join(tmpDir, "pnpm-calls.jsonl");
  process.env.VINEXT_FAKE_PNPM_LOG = logFile;
  process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ""}`;
  delete process.env.FORCE_COLOR;
  output = [];
  forwarded = [];
  vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    forwarded.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    forwarded.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreStdout();
  process.env.PATH = originalPath;
  if (originalForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = originalForceColor;
  delete process.env.VINEXT_FAKE_PNPM_LOG;
  delete process.env.VINEXT_FAKE_PNPM_BLOCK_BUILDS;
  delete process.env.VINEXT_FAKE_PNPM_FAIL;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("vinext init dependency install output", () => {
  it("keeps the package manager's colors when vinext runs in a color terminal", async () => {
    stdoutIsTerminal(8);

    await runInit();

    for (const install of installCalls()) {
      expect({ args: install.args.slice(0, 2), forceColor: install.forceColor }).toEqual({
        args: install.args.slice(0, 2),
        forceColor: "2",
      });
    }
    expect(forwarded.join("")).toContain("fake pnpm add done");
  });

  it("doesn't force colors when vinext's output is not a terminal", async () => {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });

    await runInit();

    expect(installCalls().every((call) => call.forceColor === null)).toBe(true);
  });

  it("doesn't force colors in a terminal without colors (NO_COLOR, TERM=dumb)", async () => {
    stdoutIsTerminal(1);

    await runInit();

    expect(installCalls().every((call) => call.forceColor === null)).toBe(true);
  });

  it("leaves a FORCE_COLOR the user set alone", async () => {
    stdoutIsTerminal(24);
    process.env.FORCE_COLOR = "0";

    await runInit();

    expect(installCalls().every((call) => call.forceColor === "0")).toBe(true);
  });

  it("detects a pnpm install that failed on blocked build scripts from its output", async () => {
    process.env.VINEXT_FAKE_PNPM_BLOCK_BUILDS = "1";

    await runInit();

    expect(forwarded.join("")).toContain("ERR_PNPM_IGNORED_BUILDS");
    const text = output.join("\n");
    expect(text).toContain("Dependency installation is waiting for build-script approval");
    expect(text).toContain("pnpm approve-builds");
  });

  it("still throws when a pnpm install fails for another reason with builds already ignored", async () => {
    process.env.VINEXT_FAKE_PNPM_FAIL = "1";

    await expect(runInit()).rejects.toThrow(/Command failed with exit code 1: pnpm add/);
    expect(forwarded.join("")).toContain("ERR_PNPM_FETCH_404");
    expect(output.join("\n")).not.toContain("vinext init complete!");
  });
});
