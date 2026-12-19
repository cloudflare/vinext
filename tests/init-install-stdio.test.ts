/**
 * When `vinext init` (and so `create-vinext-app`) installs dependencies, the
 * package manager writes straight to the terminal the CLI runs in, so that it
 * still sees a TTY and prints colors and progress, as create-next-app does.
 *
 * The fixture's `bin/pnpm` is a stand-in that records what its stdout is.
 * These tests run init with its real install runner (no `_exec` override).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { init } from "../packages/vinext/src/init.js";

const fixtureDir = path.resolve(import.meta.dirname, "fixtures/init-install-stdio");
const fakeBinDir = path.join(fixtureDir, "bin");

type FakePnpmCall = {
  args: string[];
  isTTY: boolean;
  dev: number;
  ino: number;
  isFIFO: boolean;
};

let tmpDir: string;
let logFile: string;
let output: string[];
const originalPath = process.env.PATH;

function readCalls(): FakePnpmCall[] {
  return fs
    .readFileSync(logFile, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as FakePnpmCall);
}

function runInit() {
  return init({
    root: path.join(tmpDir, "project"),
    skipCheck: true,
    skipCssModules: true,
    platform: "node",
  });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-init-stdio-"));
  fs.cpSync(path.join(fixtureDir, "project"), path.join(tmpDir, "project"), { recursive: true });
  logFile = path.join(tmpDir, "pnpm-calls.jsonl");
  process.env.VINEXT_FAKE_PNPM_LOG = logFile;
  process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ""}`;
  output = [];
  vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  process.env.PATH = originalPath;
  delete process.env.VINEXT_FAKE_PNPM_LOG;
  delete process.env.VINEXT_FAKE_PNPM_BLOCK_BUILDS;
  delete process.env.VINEXT_FAKE_PNPM_FAIL;
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("vinext init dependency install output", () => {
  it("lets the package manager write to the terminal directly", async () => {
    await runInit();

    const installs = readCalls().filter((call) => call.args[0] === "add");
    expect(installs.length).toBeGreaterThan(0);

    const parentStdout = fs.fstatSync(1);
    for (const install of installs) {
      expect(
        { args: install.args.slice(0, 2), dev: install.dev, ino: install.ino },
        "the install command's stdout should be the CLI's own stdout, not a pipe",
      ).toEqual({
        args: install.args.slice(0, 2),
        dev: parentStdout.dev,
        ino: parentStdout.ino,
      });
    }
  });

  it("detects a pnpm install that failed on blocked build scripts without its output", async () => {
    process.env.VINEXT_FAKE_PNPM_BLOCK_BUILDS = "1";

    await runInit();

    expect(readCalls().some((call) => call.args[0] === "ignored-builds")).toBe(true);
    const text = output.join("\n");
    expect(text).toContain("Dependency installation is waiting for build-script approval");
    expect(text).toContain("pnpm approve-builds");
  });

  it("still throws when a pnpm install fails for another reason with builds already ignored", async () => {
    process.env.VINEXT_FAKE_PNPM_FAIL = "1";

    await expect(runInit()).rejects.toThrow(/Command failed with exit code 1: pnpm add/);
    expect(output.join("\n")).not.toContain("vinext init complete!");
  });
});
