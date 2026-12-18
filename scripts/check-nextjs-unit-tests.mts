#!/usr/bin/env node
/**
 * Checks scripts/nextjs-unit-tests.json, the list of every Next.js
 * `test/unit/` test file with whether vinext ports it.
 *
 * The nightly Next.js Deploy Suite runs Next.js's `test/e2e/` suites against
 * vinext, but nothing runs `test/unit/`: those test Next.js internals directly,
 * so the cases that apply to vinext have to be ported by hand. The manifest
 * records the decision for each file, and this script keeps it from going
 * stale.
 *
 * Usage (Node >=24, native type stripping):
 *   node scripts/check-nextjs-unit-tests.mts [nextjs-dir]
 *
 * `nextjs-dir` defaults to `.nextjs-ref`, the local Next.js canary clone
 * described in AGENTS.md. The script fails when an upstream test file has no
 * entry (a new upstream test to decide on), when an entry names a file that no
 * longer exists upstream, when a file is covered by more than one entry, or
 * when an entry itself is invalid (see validateManifest).
 * scripts/check-nextjs-unit-tests.test.ts runs the validation alone in CI,
 * where no Next.js checkout exists.
 *
 * Each key is a path relative to the Next.js repository root. A key ending in
 * `/` covers every test file under that directory, for directories that don't
 * apply as a whole (such as `test/unit/eslint-plugin-next/`). Statuses:
 *
 *   ported          vinext tests port the file's cases that apply. Each file in
 *                   `vinextTests` names the upstream path in a
 *                   "Ported from Next.js" comment.
 *   partial         vinext tests cover some of it (`vinextTests`); `note` says
 *                   what is left.
 *   missing         It applies, and vinext has no equivalent yet; `note` says
 *                   what to port, and where.
 *   not-applicable  It tests something vinext does not reimplement; `reason`
 *                   says what.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type UnitTestStatus = "ported" | "partial" | "missing" | "not-applicable";

export type UnitTestEntry = {
  status: UnitTestStatus;
  vinextTests?: string[];
  note?: string;
  reason?: string;
};

export type UnitTestManifest = {
  $comment?: string;
  tests: Record<string, UnitTestEntry>;
};

export type UpstreamComparison = {
  /** Upstream test files that no entry covers. */
  unlisted: string[];
  /** Entries that cover no upstream test file. */
  stale: string[];
  /** Upstream test files covered by more than one entry (a file entry or a directory entry). */
  overlapping: string[];
};

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST_PATH = join(REPO_ROOT, "scripts", "nextjs-unit-tests.json");

const STATUSES = new Set<string>(["ported", "partial", "missing", "not-applicable"]);
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(["node_modules", ".next", ".turbo"]);

export function loadManifest(file: string = MANIFEST_PATH): UnitTestManifest {
  return JSON.parse(readFileSync(file, "utf8")) as UnitTestManifest;
}

/** Every test file under `<nextjsDir>/test/unit`, as sorted repo-relative paths. */
export function listUpstreamUnitTests(nextjsDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        out.push(relative(nextjsDir, full).split(sep).join("/"));
      }
    }
  };
  walk(join(nextjsDir, "test", "unit"));
  return out.sort();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Whether `source` has a "Ported from Next.js: <key>" comment, in a `//` or a
 * block comment line, so a path that only appears in test data doesn't count.
 */
function namesPortedFrom(source: string, key: string): boolean {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    String.raw`^\s*(?://|/?\*+)\s*Ported from Next\.js:\s*${escaped}(?![\w./-])`,
    "m",
  ).test(source);
}

/**
 * Checks the manifest on its own, without a Next.js checkout: keys, statuses,
 * the fields each status needs, and that every listed vinext test exists (and,
 * for `ported`, names the upstream file). Returns one message per problem.
 */
export function validateManifest(manifest: UnitTestManifest, repoRoot = REPO_ROOT): string[] {
  const errors: string[] = [];
  const keys = Object.keys(manifest.tests ?? {});
  if (keys.length === 0) errors.push("the manifest has no entries");

  const sorted = [...keys].sort();
  if (keys.some((key, i) => key !== sorted[i])) {
    errors.push("entries are not sorted by key");
  }

  for (const key of keys) {
    const entry = manifest.tests[key];
    const at = (message: string) => errors.push(`${key}: ${message}`);

    if (!key.startsWith("test/unit/")) at('key must start with "test/unit/"');
    const isDirectory = key.endsWith("/");
    if (!isDirectory && !TEST_FILE_RE.test(key)) {
      at('key must be a test file, or a directory ending in "/"');
    }

    if (!STATUSES.has(entry?.status)) {
      at(`unknown status ${JSON.stringify(entry?.status)}`);
      continue;
    }
    // A directory entry covers every file below it, present and future, so it
    // is only for trees that don't apply as a whole. Any other status needs a
    // decision per file.
    if (isDirectory && entry.status !== "not-applicable") {
      at(`${entry.status} needs a file key, not a directory`);
    }

    if (entry.status === "not-applicable") {
      if (!isNonEmptyString(entry.reason)) at("not-applicable needs a reason");
      if (entry.vinextTests !== undefined) at("not-applicable takes no vinextTests");
      continue;
    }

    if (entry.reason !== undefined) at(`${entry.status} takes a note, not a reason`);
    if (entry.status !== "ported" && !isNonEmptyString(entry.note)) {
      at(`${entry.status} needs a note`);
    }

    if (entry.status === "missing") {
      if (entry.vinextTests !== undefined) at("missing takes no vinextTests");
      continue;
    }

    if (!Array.isArray(entry.vinextTests) || entry.vinextTests.length === 0) {
      at(`${entry.status} needs vinextTests`);
      continue;
    }
    for (const test of entry.vinextTests) {
      const file = join(repoRoot, test);
      if (!existsSync(file)) {
        at(`vinext test ${test} does not exist`);
      } else if (!statSync(file).isFile() || !TEST_FILE_RE.test(test)) {
        at(`vinext test ${test} is not a test file`);
      } else if (entry.status === "ported" && !namesPortedFrom(readFileSync(file, "utf8"), key)) {
        at(`vinext test ${test} does not name ${key} (add a "Ported from Next.js" comment)`);
      }
    }
  }
  return errors;
}

/** Compares the manifest's keys with the upstream test files. */
export function compareWithUpstream(
  manifest: UnitTestManifest,
  upstreamFiles: readonly string[],
): UpstreamComparison {
  const keys = Object.keys(manifest.tests);
  const directories = keys.filter((key) => key.endsWith("/"));
  const files = new Set(keys.filter((key) => !key.endsWith("/")));
  const upstream = new Set(upstreamFiles);

  const unlisted: string[] = [];
  const overlapping: string[] = [];
  for (const file of upstreamFiles) {
    const entries =
      (files.has(file) ? 1 : 0) + directories.filter((dir) => file.startsWith(dir)).length;
    if (entries > 1) overlapping.push(file);
    if (entries === 0) unlisted.push(file);
  }

  const stale = keys.filter((key) =>
    key.endsWith("/") ? !upstreamFiles.some((file) => file.startsWith(key)) : !upstream.has(key),
  );

  return { unlisted, stale, overlapping };
}

function main(argv: string[]): number {
  const nextjsDir = resolve(argv[0] ?? join(REPO_ROOT, ".nextjs-ref"));
  if (!existsSync(join(nextjsDir, "test", "unit"))) {
    console.error(
      `No Next.js checkout at ${nextjsDir} (expected test/unit inside it).\n` +
        "Clone one as AGENTS.md describes, or pass its path.",
    );
    return 1;
  }

  const manifest = loadManifest();
  const errors = validateManifest(manifest);
  const { unlisted, stale, overlapping } = compareWithUpstream(
    manifest,
    listUpstreamUnitTests(nextjsDir),
  );

  const report = (title: string, lines: string[]) => {
    if (lines.length === 0) return;
    console.error(`\n${title}:`);
    for (const line of lines) console.error(`  ${line}`);
  };
  report("Invalid entries", errors);
  report("Upstream test files with no entry (decide whether they apply)", unlisted);
  report("Entries with no upstream test file (removed or renamed upstream)", stale);
  report("Upstream test files covered by more than one entry", overlapping);

  const counts = new Map<string, number>();
  for (const entry of Object.values(manifest.tests)) {
    counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
  }
  const summary = [...counts].map(([status, count]) => `${count} ${status}`).join(", ");
  console.log(`\nscripts/nextjs-unit-tests.json: ${summary}.`);

  const failed = errors.length + unlisted.length + stale.length + overlapping.length > 0;
  if (!failed) console.log("Every Next.js test/unit file has an entry.");
  return failed ? 1 : 0;
}

/**
 * Whether the module at `moduleUrl` is the script Node was started with
 * (`argv1`). Compares file URLs, so a path that needs encoding (a space) or a
 * Windows path still matches, and follows symlinks as Node does for the entry.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  let path = resolve(argv1);
  try {
    path = realpathSync(path);
  } catch {
    // Not on disk: compare the resolved path as given.
  }
  return moduleUrl === pathToFileURL(path).href;
}

if (isEntryPoint(import.meta.url, process.argv[1])) process.exitCode = main(process.argv.slice(2));
