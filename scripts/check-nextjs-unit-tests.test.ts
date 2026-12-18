import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  compareWithUpstream,
  isEntryPoint,
  loadManifest,
  validateManifest,
  type UnitTestManifest,
} from "./check-nextjs-unit-tests.mts";

const manifest = (tests: UnitTestManifest["tests"]): UnitTestManifest => ({ tests });

describe("scripts/nextjs-unit-tests.json", () => {
  // CI has no Next.js checkout, so only the manifest's own consistency is
  // checked here; `node scripts/check-nextjs-unit-tests.mts` compares it with
  // upstream.
  it("is valid, and every ported test names its upstream file", () => {
    expect(validateManifest(loadManifest())).toEqual([]);
  });
});

describe("validateManifest", () => {
  it("accepts each status with the fields it needs", () => {
    expect(
      validateManifest(
        manifest({
          "test/unit/a.test.ts": {
            status: "ported",
            vinextTests: ["tests/nextjs-unit/accept-headers.test.ts"],
          },
          "test/unit/accept-headers.test.ts": {
            status: "ported",
            vinextTests: ["tests/nextjs-unit/accept-headers.test.ts"],
          },
          "test/unit/b.test.ts": {
            status: "partial",
            vinextTests: ["tests/image-config.test.ts"],
            note: "some cases",
          },
          "test/unit/c.test.ts": { status: "missing", note: "port it" },
          "test/unit/d/": { status: "not-applicable", reason: "tooling" },
        }),
      ),
    ).toEqual([
      'test/unit/a.test.ts: vinext test tests/nextjs-unit/accept-headers.test.ts does not name test/unit/a.test.ts (add a "Ported from Next.js" comment)',
    ]);
  });

  it("needs the upstream path in a Ported from Next.js comment, not just anywhere", () => {
    // This file names test/unit/a.test.ts in its test data only.
    expect(
      validateManifest(
        manifest({
          "test/unit/a.test.ts": {
            status: "ported",
            vinextTests: ["scripts/check-nextjs-unit-tests.test.ts"],
          },
        }),
      ),
    ).toEqual([
      'test/unit/a.test.ts: vinext test scripts/check-nextjs-unit-tests.test.ts does not name test/unit/a.test.ts (add a "Ported from Next.js" comment)',
    ]);
  });

  it("reports unsorted keys, bad keys and unknown statuses", () => {
    expect(
      validateManifest(
        manifest({
          "test/unit/z.test.ts": { status: "not-applicable", reason: "tooling" },
          "test/unit/a.test.ts": { status: "skipped" as never },
          "test/e2e/foo/foo.test.ts": { status: "not-applicable", reason: "tooling" },
          "test/unit/fixture.ts": { status: "not-applicable", reason: "tooling" },
        }),
      ),
    ).toEqual([
      "entries are not sorted by key",
      'test/unit/a.test.ts: unknown status "skipped"',
      'test/e2e/foo/foo.test.ts: key must start with "test/unit/"',
      'test/unit/fixture.ts: key must be a test file, or a directory ending in "/"',
    ]);
  });

  it("reports the fields a status lacks or does not take", () => {
    expect(
      validateManifest(
        manifest({
          "test/unit/a.test.ts": { status: "not-applicable", reason: " " },
          "test/unit/b.test.ts": { status: "missing", vinextTests: ["tests/image-config.test.ts"] },
          "test/unit/c.test.ts": { status: "partial", reason: "why", vinextTests: [] },
          "test/unit/d/": {
            status: "partial",
            note: "some",
            vinextTests: ["tests/does-not-exist.test.ts"],
          },
          "test/unit/e/": { status: "missing", note: "port it" },
          "test/unit/f.test.ts": { status: "partial", note: "some", vinextTests: ["tests"] },
          "test/unit/g.test.ts": {
            status: "ported",
            vinextTests: ["scripts/nextjs-unit-tests.json"],
          },
        }),
      ),
    ).toEqual([
      "test/unit/a.test.ts: not-applicable needs a reason",
      "test/unit/b.test.ts: missing needs a note",
      "test/unit/b.test.ts: missing takes no vinextTests",
      "test/unit/c.test.ts: partial takes a note, not a reason",
      "test/unit/c.test.ts: partial needs a note",
      "test/unit/c.test.ts: partial needs vinextTests",
      "test/unit/d/: partial needs a file key, not a directory",
      "test/unit/d/: vinext test tests/does-not-exist.test.ts does not exist",
      "test/unit/e/: missing needs a file key, not a directory",
      "test/unit/f.test.ts: vinext test tests is not a test file",
      "test/unit/g.test.ts: vinext test scripts/nextjs-unit-tests.json is not a test file",
    ]);
  });
});

describe("compareWithUpstream", () => {
  const upstream = [
    "test/unit/a.test.ts",
    "test/unit/eslint/one.test.ts",
    "test/unit/eslint/rules/three.test.ts",
    "test/unit/eslint/two.test.ts",
    "test/unit/new.test.ts",
  ];

  it("covers upstream files by file and by directory entries", () => {
    expect(
      compareWithUpstream(
        manifest({
          "test/unit/a.test.ts": { status: "missing", note: "port it" },
          "test/unit/eslint/": { status: "not-applicable", reason: "lint" },
          "test/unit/new.test.ts": { status: "missing", note: "port it" },
        }),
        upstream,
      ),
    ).toEqual({ unlisted: [], stale: [], overlapping: [] });
  });

  it("reports new upstream files, removed ones and double entries", () => {
    expect(
      compareWithUpstream(
        manifest({
          "test/unit/a.test.ts": { status: "missing", note: "port it" },
          "test/unit/eslint/": { status: "not-applicable", reason: "lint" },
          "test/unit/eslint/one.test.ts": { status: "not-applicable", reason: "lint" },
          "test/unit/gone.test.ts": { status: "not-applicable", reason: "removed" },
          "test/unit/gone-dir/": { status: "not-applicable", reason: "removed" },
        }),
        upstream,
      ),
    ).toEqual({
      unlisted: ["test/unit/new.test.ts"],
      stale: ["test/unit/gone.test.ts", "test/unit/gone-dir/"],
      overlapping: ["test/unit/eslint/one.test.ts"],
    });
  });

  it("reports files covered by two directory entries", () => {
    expect(
      compareWithUpstream(
        manifest({
          "test/unit/a.test.ts": { status: "missing", note: "port it" },
          "test/unit/eslint/": { status: "not-applicable", reason: "lint" },
          "test/unit/eslint/rules/": { status: "not-applicable", reason: "lint rules" },
          "test/unit/new.test.ts": { status: "missing", note: "port it" },
        }),
        upstream,
      ),
    ).toEqual({ unlisted: [], stale: [], overlapping: ["test/unit/eslint/rules/three.test.ts"] });
  });
});

describe("isEntryPoint", () => {
  it("matches the script Node runs, including paths that need URL encoding", () => {
    const script = "/tmp/vinext checkout/scripts/check-nextjs-unit-tests.mts";
    expect(isEntryPoint(pathToFileURL(script).href, script)).toBe(true);
    expect(isEntryPoint(pathToFileURL(script).href, "/tmp/other.mts")).toBe(false);
    expect(isEntryPoint(pathToFileURL(script).href, undefined)).toBe(false);
  });
});
