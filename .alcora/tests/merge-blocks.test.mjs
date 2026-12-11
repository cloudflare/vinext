// Tests for vinext's merge blocks: the judge's answer and diff, and the
// workflow's questions. Run: node --test .alcora/tests/merge-blocks.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { normalize, KINDS, SCOPES, CONCERNS } = require("../merge-judge/answer.cjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const json = (file) => JSON.parse(readFileSync(path.join(here, file), "utf8"));
const judgeSpec = json("../merge-judge/alcora.json");
const workflow = json("../merge-ready-fix/alcora.json").workflow;
const node = (id) => workflow.nodes.find((n) => n.id === id);
const next = (id, label) => workflow.edges.find((e) => e[0] === id && e[2] === label)?.[1];

/** What Check merge state lists for each pull request (pulls.mergeable on Alcora's dev). */
const PULL_FIELDS = new Set([
  "number",
  "repository",
  "head_sha",
  "base",
  "title",
  "author",
  "author_role",
  "assignees",
]);

void describe("The judge's answer", () => {
  void it("keeps an answer the questions know", () => {
    const out = normalize({
      kind: "parity_fix",
      scope: "contained",
      tested: true,
      next_reference: true,
      concerns: [],
      confidence: "high",
      report: "Fine.",
    });
    assert.deepEqual(
      [out.kind, out.scope, out.tested, out.next_reference, out.concern_count, out.confidence],
      ["parity_fix", "contained", true, true, 0, "high"],
    );
    // Plain words, so no underscore can start emphasis where the report is shown.
    assert.match(out.report, /^Fine\.\n\nKind: parity fix\. Scope: contained\. Tested\./);
    assert.match(out.report, /0 concern\(s\)\. Confidence: high\./);
    assert.doesNotMatch(out.report.split("\n").at(-1), /_/);
  });

  void it("reads anything else as the answer that sends the fix to a person", () => {
    const out = normalize({
      kind: "trivial",
      scope: "small",
      tested: "yes",
      concerns: [{ id: "made_up", evidence: "@james look" }],
      confidence: "certain",
    });
    assert.deepEqual(
      [out.kind, out.scope, out.tested, out.confidence],
      ["other", "beyond", false, "low"],
    );
    assert.equal(out.concern_count, 3);
    assert.ok(out.concerns.every((c) => c.id === "other"));
    assert.match(out.concerns[0].evidence, /^made_up: @⁠james look$/);
    assert.match(out.report, /3 concern\(s\): other\. Confidence: low\./);
  });

  void it("reads a missing or broken list of concerns as a concern", () => {
    const sure = { kind: "bug_fix", scope: "contained", tested: true, confidence: "high" };
    for (const concerns of [undefined, null, "none", {}]) {
      const out = normalize({ ...sure, concerns });
      assert.equal(out.concern_count, 1, JSON.stringify(concerns));
      assert.match(out.concerns[0].evidence, /^The judge gave no list of concerns/);
    }
    const out = normalize({ ...sure, concerns: [null, 3, "plain words"] });
    assert.deepEqual(
      out.concerns.map((c) => c.evidence),
      [
        "The judge gave a concern that isn't one (null).",
        "The judge gave a concern that isn't one (3).",
        "plain words",
      ],
    );
  });

  void it("takes the last json block of a finished judge, and fails a judge that didn't finish", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "merge-judge-answer-"));
    const script = path.join(here, "../merge-judge/answer.cjs");
    const fence = "`".repeat(3);
    const block = (value) => `${fence}json\n${JSON.stringify(value)}\n${fence}`;
    /** Runs answer.cjs on a transcript of these messages: its answer.json, or what it failed with. */
    const run = (...messages) => {
      const transcript = path.join(dir, "judge.jsonl");
      writeFileSync(transcript, `${messages.map((m) => JSON.stringify(m)).join("\n")}\nnot json\n`);
      rmSync(path.join(dir, "answer.json"), { force: true });
      try {
        execFileSync("node", [script, "--transcript", transcript, "--out", dir], { stdio: "pipe" });
        return JSON.parse(readFileSync(path.join(dir, "answer.json"), "utf8"));
      } catch (error) {
        return { failed: String(error.stderr) };
      }
    };
    const done = (text) => ({ type: "result", subtype: "success", is_error: false, result: text });
    try {
      // A block quoted from a pull request earlier doesn't count; the last one does.
      const quoted = block({ kind: "parity_fix", scope: "contained", confidence: "high" });
      const own = block({ kind: "feature", scope: "contained", concerns: [], confidence: "high" });
      assert.equal(run(done("draft"), done(`${quoted}\n\nMy answer:\n${own}`)).kind, "feature");
      assert.match(run({ type: "assistant" }).failed, /has no result/);
      assert.match(
        run({ type: "result", subtype: "error_max_turns", is_error: true }).failed,
        /didn't finish \(error_max_turns\)/,
      );
      assert.match(
        run(done(`${own}\n${fence}json\n{ not json\n${fence}`)).failed,
        /isn't an answer/,
      );
      assert.match(run(done(block([1]))).failed, /isn't an answer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("keeps at most 20 concerns, and says how many it left out", () => {
    const out = normalize({
      kind: "bug_fix",
      scope: "contained",
      concerns: Array.from({ length: 25 }, () => ({ id: "cache_semantics", evidence: "x" })),
    });
    assert.equal(out.concern_count, 21);
    assert.match(out.concerns.at(-1).evidence, /5 more concerns left out/);
  });

  void it("knows the same values as the template's outputs and its instructions", () => {
    const values = (name) =>
      judgeSpec.template.outputs.find((o) => o.name === name).values.map((v) => v.value);
    assert.deepEqual(values("kind"), KINDS);
    assert.deepEqual(values("scope"), SCOPES);
    const instructions = readFileSync(path.join(here, "../merge-judge/instructions.md"), "utf8");
    for (const id of [...KINDS, ...CONCERNS]) assert.ok(instructions.includes(`\`${id}\``), id);
  });

  void it("diffs each pull request against its own merge base, and lists the dependencies they add", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "merge-judge-prepare-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
    const script = path.join(here, "../merge-judge/prepare.cjs");
    const out = path.join(dir, ".out");
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          dependencies: { a: "1", d: "workspace:*", e: "^1", f: "^1" },
          overrides: { h: { ".": "^1", i: "file:../i" } },
        }),
      );
      git("add", ".");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      assert.throws(
        () => execFileSync("node", [script, "--out", dir], { cwd: dir, stdio: "pipe" }),
        /no pull requests/,
      );
      // #12 bumps a, adds b and a workspace package, moves d off its workspace,
      // e to an alias, f to a catalog, and overrides g; #13, stacked on it,
      // adds c to a fixture.
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          dependencies: {
            a: "2",
            b: "1",
            own: "workspace:*",
            d: "^1",
            e: "npm:evil@1",
            f: "catalog:",
          },
          pnpm: { overrides: { g: "github:x/g" } },
          overrides: { h: { ".": "^1", i: "npm:evil@1" } },
        }),
      );
      git("commit", "-qam", "twelve");
      const twelve = git("rev-parse", "HEAD");
      mkdirSync(path.join(dir, "tests/fixtures/x"), { recursive: true });
      writeFileSync(
        path.join(dir, "tests/fixtures/x/package.json"),
        JSON.stringify({ devDependencies: { c: "1" } }),
      );
      git("add", ".");
      git("commit", "-qm", "thirteen");
      for (const [n, head, mb] of [
        [13, "HEAD", twelve],
        [12, twelve, base],
      ]) {
        git("update-ref", `refs/alcora/pulls/${n}/head`, head);
        git("update-ref", `refs/alcora/pulls/${n}/merge-base`, mb);
      }
      mkdirSync(out);
      execFileSync("node", [script, "--out", out], { cwd: dir });
      const change = readFileSync(path.join(out, "change.md"), "utf8");
      assert.match(change, /^# The change \(untrusted/);
      assert.deepEqual(
        [...change.matchAll(/^## #(\d+): /gm)].map((m) => m[1]),
        ["12", "13"],
      );
      // A stack's layer shows only its own commits.
      assert.doesNotMatch(change.slice(change.indexOf("## #13")), /"b":"1"/);
      assert.deepEqual(JSON.parse(readFileSync(path.join(out, "deps.json"), "utf8")).added, [
        "#12 package.json: b (dependencies)",
        "#12 package.json: d (dependencies, was workspace:*, now ^1)",
        "#12 package.json: e (dependencies, was ^1, now npm:evil@1)",
        "#12 package.json: i (overrides > h, was file:../i, now npm:evil@1)",
        "#12 package.json: g (pnpm.overrides)",
        "#13 tests/fixtures/x/package.json: c (devDependencies)",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("cuts the diffs at the last whole file that fits, and says so", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "merge-judge-cut-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: dir,
        encoding: "utf8",
      }).trim();
    const out = path.join(dir, ".out");
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(path.join(dir, "keep.txt"), "x\n");
      git("add", ".");
      git("commit", "-qm", "base");
      git("update-ref", "refs/alcora/pulls/7/merge-base", "HEAD");
      // Two files of 120,000 characters each: the first fits in 200,000, the second doesn't.
      const big = `${"y".repeat(99)}\n`.repeat(1200);
      writeFileSync(path.join(dir, "a.txt"), big);
      writeFileSync(path.join(dir, "b.txt"), big);
      git("add", ".");
      git("commit", "-qm", "seven");
      git("update-ref", "refs/alcora/pulls/7/head", "HEAD");
      mkdirSync(out);
      execFileSync("node", [path.join(here, "../merge-judge/prepare.cjs"), "--out", out], {
        cwd: dir,
      });
      const change = readFileSync(path.join(out, "change.md"), "utf8");
      assert.match(change, /a\.txt \| 1200 \+/);
      assert.match(change, /b\.txt \| 1200 \+/);
      assert.match(change, /diff --git a\/a\.txt/);
      assert.doesNotMatch(change, /diff --git a\/b\.txt/);
      assert.match(change, /stops at the last whole file that does/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

void describe("The workflow's questions", () => {
  const judgeOutputs = Object.fromEntries(judgeSpec.template.outputs.map((o) => [o.name, o]));
  /** Each step between Check merge state and the judge, and the branch that goes on. */
  const GATES = [
    ["into_main", "yes"],
    ["confidential", "no"],
    ["is_author", "no"],
    ["is_breaking", "no"],
    ["count", undefined],
    ["is_guarded", "no"],
    ["is_big", "no"],
  ];

  void it("checks the issue's merge state, then holds at each fact in turn before the judge", () => {
    // Only a workflow's move (Address PR review's, once the head is approved) starts it.
    assert.equal(node("ready").config.movedBy, "workflow");
    assert.equal(next("ready", undefined), "check");
    assert.equal(node("check").config.issue, "{{trigger.issue.id}}");
    assert.equal(next("check", "yes"), "unassigned");
    let at = next("unassigned", "yes");
    for (const [id, on] of GATES) {
      assert.equal(at, id);
      if (on)
        assert.equal(
          workflow.edges.filter((e) => e[0] === id).length,
          1,
          `${id} holds on its other branch`,
        );
      at = next(id, on);
    }
    assert.equal(at, "judge");
    assert.equal(next("check", "no"), undefined);
  });

  void it("asks whether a person has taken the change over, as Check merge state reads it, before judging and again before merging", () => {
    for (const [check, gate] of [
      ["check", "unassigned"],
      ["again", "still_free"],
    ]) {
      assert.equal(node(check).kind, "pulls.mergeable");
      assert.equal(node(check).config.issue, "{{trigger.issue.id}}");
      assert.equal(node(gate).config.mode, "all");
      const asked = [
        [`steps.${check}.outputs.issue`, "assignees", "empty", "", undefined],
        [`steps.${check}.outputs.issue`, "state", "==", "ist_change_ready", undefined],
        [`steps.${check}.outputs.pulls`, "assignees", "empty", "", "all"],
      ];
      // Before the judge, Confidential? asks it; before the merge, the same If does.
      if (check === "again")
        asked.splice(2, 0, [
          `steps.${check}.outputs.issue`,
          "confidential",
          "is_false",
          "",
          undefined,
        ]);
      assert.deepEqual(
        node(gate).config.conditions.map((c) => [c.path, c.field, c.op, c.value, c.each]),
        asked,
      );
      assert.deepEqual(
        workflow.edges.filter((e) => e[0] === gate).map((e) => e[2]),
        ["yes"],
        `${gate} holds on its other branch`,
      );
    }
    assert.equal(next("again", "no"), undefined);
  });

  void it("asks of every pull request what Check merge state lists, with lists tested item by item", () => {
    for (const id of ["is_author", "is_breaking"])
      for (const c of node(id).config.conditions) {
        assert.equal(c.path, "steps.check.outputs.pulls", id);
        assert.ok(PULL_FIELDS.has(c.field), `${id} ${c.field}`);
        assert.ok(["any", "all"].includes(c.each), id);
      }
    // A stack's upper pull requests go into the one below; `into` is where the change ends up.
    assert.deepEqual(node("into_main").config.conditions, [
      { path: "steps.check.outputs.into", op: "==", value: "main", each: "all" },
    ]);
    // A stack of two, as Check merge state reads it: the top goes into the bottom's branch.
    const stack = {
      into: ["main"],
      pulls: [
        { number: 1, base: "main" },
        { number: 2, base: "t3/fix-1" },
      ],
    };
    const [into] = node("into_main").config.conditions;
    assert.ok(stack[into.path.split(".").at(-1)].every((branch) => branch === into.value));
    assert.ok(!stack.pulls.every((pull) => pull.base === "main"));
    assert.deepEqual(node("confidential").config.conditions, [
      { path: "steps.check.outputs.issue", op: "is_true", value: "", field: "confidential" },
    ]);
    const author = node("is_author").config;
    assert.equal(author.mode, "all");
    assert.deepEqual(
      author.conditions.map((c) => [c.field, c.op, c.value]),
      [
        ["author_role", "not_one_of", "OWNER, MEMBER, COLLABORATOR"],
        ["author", "not_one_of", "alcora-dev[bot]"],
      ],
    );
    const breaking = new RegExp(node("is_breaking").config.conditions[0].value, "i");
    assert.ok(breaking.test("feat(router)!: drop x") && breaking.test("fix!: y"));
    assert.ok(!breaking.test("fix(router): keep x!") && !breaking.test("fix: a!b"));
  });

  void it("counts source lines apart from tests, fixtures and docs, and holds CI and release files", () => {
    const count = node("count");
    assert.equal(count.kind, "alcora/count-changes-by-path");
    assert.equal(count.config.pulls, "{{steps.check.outputs.pulls}}");
    const groups = Object.fromEntries(
      count.config.groups.split("\n").map((line) => {
        const [name, pats] = line.split(/:\s*/, 2);
        return [name, pats.split(/,\s*/)];
      }),
    );
    assert.deepEqual(Object.keys(groups), ["tests", "docs", "guarded"]);
    assert.ok(groups.tests.includes("**/fixtures/**") && groups.tests.includes("**/e2e/**"));
    for (const fine of ["AGENTS.md", "pnpm-lock.yaml", "**/package.json", "**/playwright.config.*"])
      assert.ok(!groups.guarded.includes(fine), fine);
    assert.deepEqual(node("is_guarded").config.conditions, [
      { path: "steps.count.outputs.groups", op: ">", value: "0", field: "guarded.files" },
    ]);
    assert.equal(node("is_big").config.mode, "any");
    assert.deepEqual(node("is_big").config.conditions, [
      { path: "steps.count.outputs.unmatched", op: ">", value: "300", field: "lines" },
      { path: "steps.count.outputs.complete", op: "is_false", value: "" },
    ]);
    assert.ok(workflow.dependencies["alcora/count-changes-by-path"]);
  });

  void it("merges only when no dependency is added and every one of the judge's answers needs no person", () => {
    const line = [];
    const on = { adds_dep: "no", has_concerns: "no" };
    for (let at = next("judge", undefined); at !== "again"; at = next(at, on[at] ?? "yes")) {
      assert.ok(at, "the line ends before Check merge state again");
      line.push(at);
      assert.equal(
        workflow.edges.filter((e) => e[0] === at).length,
        1,
        `${at} holds on its other branch`,
      );
      for (const c of node(at).config.conditions) {
        const [, name] = /^steps\.judge\.outputs\.(\w+)$/.exec(c.path) ?? [];
        const output = judgeOutputs[name];
        assert.ok(output, c.path);
        if (output.type === "enum")
          assert.ok(
            output.values.some((v) => v.value === c.value),
            `${c.path} ${c.value}`,
          );
        if (output.type === "boolean") assert.equal(c.value, "true");
      }
    }
    assert.deepEqual(line, [
      "adds_dep",
      "has_concerns",
      "is_kind",
      "in_scope",
      "is_proved",
      "shows_next",
      "is_sure",
    ]);
    assert.deepEqual(node("adds_dep").config.conditions, [
      { path: "steps.judge.outputs.dependencies_added", op: "not_empty", value: "" },
    ]);
    assert.deepEqual(node("is_sure").config.conditions, [
      { path: "steps.judge.outputs.confidence", op: "==", value: "high" },
    ]);
    // When the dependency check didn't run, its default is a line, not an empty list, so it holds.
    assert.ok(judgeOutputs.dependencies_added.default.length > 0);
  });

  void it("gives the judge the pull requests Check merge state read, with a prompt from steps that exist", () => {
    const judge = node("judge").config;
    assert.equal(judge.pull, "{{steps.check.outputs.pulls}}");
    assert.equal(judge.base, undefined);
    assert.equal(judgeSpec.template.needsBase, false);
    assert.equal(judge.prompt, judgeSpec.template.defaults.prompt);
    assert.doesNotMatch(JSON.stringify(judgeSpec.template.defaults), /steps\./);
    const steps = new Set(workflow.nodes.map((n) => n.id));
    for (const [, id] of JSON.stringify(workflow.nodes).matchAll(/steps\.(\w+)\./g))
      assert.ok(steps.has(id), id);
  });

  void it("posts nothing, merges what the first Check merge state read, and stalls a change merged part way", () => {
    assert.deepEqual(
      workflow.nodes.filter((n) => /comment/.test(n.kind)).map((n) => n.id),
      [],
    );
    assert.deepEqual(
      workflow.edges.filter((e) => e[1] === "merge"),
      [["still_free", "merge", "yes"]],
    );
    assert.deepEqual(node("merge").config, {
      issue: "{{trigger.issue.id}}",
      pulls: "{{steps.check.outputs.pulls}}",
    });
    assert.deepEqual(
      workflow.edges.filter((e) => e[0] === "merge"),
      [["merge", "is_partial", "not_merged"]],
    );
    assert.equal(next("is_sure", "yes"), "again");
    assert.equal(next("again", "yes"), "still_free");
    assert.equal(next("is_partial", "yes"), "stall_partial");
    assert.match(node("stall_partial").config.note, /steps\.merge\.outputs\.problem/);
  });
});
