import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SRC_ROOT = path.resolve(import.meta.dirname, "../packages/vinext/src");
const TESTS_ROOT = path.resolve(import.meta.dirname);

let fixtureDir: string | undefined;
let fixtureLinkDir: string | undefined;
let testFixtureLinkDir: string | undefined;

function createFixtureDir(): string {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-lint-rule-fixtures-"));
  fixtureLinkDir = path.join(SRC_ROOT, `__lint_rule_fixtures__-${path.basename(fixtureDir)}`);
  fs.symlinkSync(fixtureDir, fixtureLinkDir, "dir");
  return fixtureDir;
}

function writeFixture(name: string, source: string): string {
  const dir = fixtureDir ?? createFixtureDir();
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, "utf-8");
  return path.join(fixtureLinkDir ?? dir, name);
}

function writeTestFixture(name: string, source: string): string {
  fixtureDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "vinext-lint-rule-fixtures-"));
  testFixtureLinkDir ??= path.join(
    TESTS_ROOT,
    `__lint_rule_fixtures__-${path.basename(fixtureDir)}`,
  );
  if (!fs.existsSync(testFixtureLinkDir)) {
    fs.symlinkSync(fixtureDir, testFixtureLinkDir, "dir");
  }
  const file = path.join(fixtureDir, name);
  fs.writeFileSync(file, source, "utf-8");
  return path.join(testFixtureLinkDir, name);
}

// Each call spawns a full `vp lint` run, which can outlast the default 5s
// test timeout on a busy CI runner, so the tests below set their own.
function runLint(files: readonly string[]): { status: number | null; output: string } {
  const result = spawnSync("vp", ["lint", ...files], {
    cwd: path.resolve(import.meta.dirname, ".."),
    encoding: "utf-8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  };
}

const FIXTURE_LINK_PREFIX = "__lint_rule_fixtures__-";
const FIXTURE_DIR_PREFIX = "vinext-lint-rule-fixtures-";

// An interrupted run never reaches afterEach, so its links stay in src/ and
// tests/ (and tests/ ones would read as test files). Only links are removed,
// with the temporary fixture directory they point to.
beforeAll(() => {
  for (const root of [SRC_ROOT, TESTS_ROOT]) {
    for (const entry of fs.readdirSync(root)) {
      if (!entry.startsWith(FIXTURE_LINK_PREFIX)) continue;
      const link = path.join(root, entry);
      if (!fs.lstatSync(link).isSymbolicLink()) continue;
      const target = path.resolve(root, fs.readlinkSync(link));
      fs.rmSync(link, { recursive: true, force: true });
      if (
        path.dirname(target) === path.resolve(os.tmpdir()) &&
        path.basename(target).startsWith(FIXTURE_DIR_PREFIX)
      ) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }
});

afterEach(() => {
  // Windows treats a directory symlink as a directory, so rmSync needs
  // `recursive` to unlink it; on a symlink it removes only the link, not the
  // target (fixtureDir is removed separately below).
  if (fixtureLinkDir) {
    fs.rmSync(fixtureLinkDir, { recursive: true, force: true });
    fixtureLinkDir = undefined;
  }
  if (testFixtureLinkDir) {
    fs.rmSync(testFixtureLinkDir, { recursive: true, force: true });
    testFixtureLinkDir = undefined;
  }
  if (!fixtureDir) return;
  fs.rmSync(fixtureDir, { recursive: true, force: true });
  fixtureDir = undefined;
});

describe("prefer-shared-utils oxlint rule", () => {
  it("reports local shared-helper definitions across source and generated templates", () => {
    const functionFile = writeFixture(
      "function-helper.ts",
      `
export function isPromiseLike(value: unknown): boolean {
  return value !== null;
}
`,
    );
    const constFile = writeFixture(
      "const-helper.ts",
      `
export const isPromiseLike = (value: unknown): boolean => value !== null;
`,
    );
    const generatedTemplateFile = writeFixture(
      "generated-template.ts",
      `
export const generatedSource = \`
function isPromiseLike(value) {
  return value !== null;
}
\`;
`,
    );
    const exportConstFile = writeFixture(
      "export-const-helper.ts",
      `
export const compareStrings = (left: string, right: string): number =>
  left.localeCompare(right);
`,
    );
    const semanticAliasFile = writeFixture(
      "semantic-alias-helper.ts",
      `
export const compareAppElementsSlotIds = (left: string, right: string): number =>
  left.localeCompare(right);
`,
    );
    const reExportFile = writeFixture(
      "re-export-helper.ts",
      `
export function findFileWithExts(): boolean {
  return false;
}
`,
    );
    // A helper definition embedded in a template literal that also contains an
    // apostrophe and a block-comment sequence before it. These must not be
    // treated as string/comment openers that mask the subsequent definition.
    const templateApostropheFile = writeFixture(
      "template-apostrophe.ts",
      `
export const generatedSource = \`
This template body documents the user's generated output.
function findFileWithExts(value) {
  return value;
}
\`;
`,
    );

    const result = runLint([
      functionFile,
      constFile,
      generatedTemplateFile,
      exportConstFile,
      semanticAliasFile,
      reExportFile,
      templateApostropheFile,
    ]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("function-helper.ts");
    expect(result.output).toContain("const-helper.ts");
    expect(result.output).toContain("generated-template.ts");
    expect(result.output).toContain("export-const-helper.ts");
    expect(result.output).toContain("semantic-alias-helper.ts");
    expect(result.output).toContain("re-export-helper.ts");
    expect(result.output).toContain("template-apostrophe.ts");
    expect(result.output).toContain("Use shared isPromiseLike");
    expect(result.output).toContain("Use shared compareStrings");
    expect(result.output).toContain("Use shared compareAppElementsSlotIds");
    expect(result.output).toContain("Use shared findFileWithExts");
  }, 30_000);

  it("reports local shared-helper definitions in tests", () => {
    const testHelperFile = writeTestFixture(
      "copied-record-helper.test.ts",
      `
function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

void isUnknownRecord({});
`,
    );

    const result = runLint([testHelperFile]);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain("copied-record-helper.test.ts");
    expect(result.output).toContain("Use shared isUnknownRecord");
  }, 30_000);

  it("reports each helper once after many comments and escaped strings", () => {
    const file = writeFixture(
      "many-masked-spans.ts",
      [
        "export const docs = [",
        ...Array.from(
          { length: 2_000 },
          () => String.raw`/* 😀 */ "escaped \" function isPromiseLike() {}", 'user\'s // docs',`,
        ),
        "].join('');",
        "/* adjacent *//* comments */ function /* separator */ isPromiseLike(value: unknown) {",
        "  return value !== null;",
        "}",
        "export const generatedSource = `",
        "The user's output contains /* comments */ and // text.",
        "An escaped backtick: \\`",
        "function isPromiseLike(value) { return value !== null; }",
        "`;",
        "// A declaration after the generated template must still be checked.",
        "export const compareStrings = (left: string, right: string) => left.localeCompare(right);",
        "void isPromiseLike(null);",
      ].join("\n"),
    );

    const result = runLint([file]);

    expect(result.status).not.toBe(0);
    expect(result.output.match(/Use shared isPromiseLike from/g)).toHaveLength(1);
    expect(result.output.match(/Use shared compareStrings from/g)).toHaveLength(1);
  }, 30_000);

  it("masks test templates and escaped quotes without hiding later declarations", () => {
    const file = writeTestFixture(
      "escaped-templates.test.ts",
      [
        "export const fixture = `",
        "The user's fixture contains /* and // and an escaped backtick: \\`",
        "function isPromiseLike(value) { return value !== null; }",
        "`;",
        String.raw`export const doubleQuoted = "escaped \" function compareStrings() {}";`,
        String.raw`export const singleQuoted = 'escaped \' function findFileWithExts() {}';`,
        String.raw`export const backslash = "\\";`,
        "// function isPromiseLike() {}",
        "/* function compareStrings() {} */",
        "export function isUnknownRecord(value: unknown) { return value !== null; }",
      ].join("\r\n"),
    );

    const result = runLint([file]);

    expect(result.status).not.toBe(0);
    expect(result.output.match(/Use shared isUnknownRecord from/g)).toHaveLength(1);
    expect(result.output).not.toContain("Use shared isPromiseLike");
    expect(result.output).not.toContain("Use shared compareStrings");
    expect(result.output).not.toContain("Use shared findFileWithExts");
  }, 30_000);

  it("allows canonical modules, comments, and ordinary strings", () => {
    const commentsAndStringsFile = writeFixture(
      "comments-and-strings.ts",
      `
// function isPromiseLike(value: unknown): boolean
/* const isPromiseLike = (value: unknown): boolean => true; */
export const docs = "function isPromiseLike(value) { return true; }";
`,
    );

    const result = runLint([
      path.join(SRC_ROOT, "utils/promise.ts"),
      path.join(SRC_ROOT, "server/app-elements-wire.ts"),
      path.join(SRC_ROOT, "entries/pages-entry-helpers.ts"),
      commentsAndStringsFile,
    ]);

    expect(result.status).toBe(0);
    expect(result.output).not.toContain("prefer-shared-utils");
  }, 30_000);
});
