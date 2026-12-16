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
const { normalize, KINDS, SCOPES, CONCERNS, FIXABLE } = require("../merge-judge/answer.cjs");
const MAINTAINER_CALL = "merge judge: maintainer's call";
const SENT_BACK = "merge judge: sent back";
const SENT_TWICE = "merge judge: sent back twice";
const SENT_THRICE = "merge judge: sent back three times";

const here = path.dirname(fileURLToPath(import.meta.url));
const json = (file) => JSON.parse(readFileSync(path.join(here, file), "utf8"));
const judgeSpec = json("../merge-judge/alcora.json");
const workflow = json("../merge-ready-fix/alcora.json").workflow;
const node = (id) => workflow.nodes.find((n) => n.id === id);
const next = (id, label) => workflow.edges.find((e) => e[0] === id && e[2] === label)?.[1];
const address = json("../address-pr-review/alcora.json").workflow;
const addressNode = (id) => address.nodes.find((n) => n.id === id);
const JUDGES = ["judge_parity", "judge_scope"];
const SENT_BACK_HEADING = "### Merge judge: concerns to address";

/** A Next.js canary clone in `dir/.nextjs-ref`, committed at `date` (now by default), as setup keeps one. */
function addCanary(dir, date) {
  const ref = path.join(dir, ".nextjs-ref");
  for (const folder of ["packages/next/src", "test/e2e", "test/unit"]) {
    mkdirSync(path.join(ref, folder), { recursive: true });
    writeFileSync(path.join(ref, folder, "x.ts"), "export {};\n");
  }
  const env = {
    ...process.env,
    ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}),
  };
  const git = (...args) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: ref,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "canary");
  git("add", ".");
  git("commit", "-qm", "canary");
  // As the setup command's clone has it: vercel/next.js's canary.
  git("remote", "add", "origin", "https://github.com/vercel/next.js");
  git("update-ref", "refs/remotes/origin/canary", "HEAD");
  return git("rev-parse", "HEAD");
}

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

  void it("counts a concern fixable only when the judge said so and its kind is the author's to settle", () => {
    const out = normalize(
      {
        kind: "parity_fix",
        scope: "contained",
        tested: true,
        next_reference: true,
        concerns: [
          { id: "parity_gap_left", fixable: true, evidence: "prod-server.ts:2719 @james" },
          { id: "cache_semantics", fixable: "yes", evidence: "a" },
          { id: "made_up", fixable: true, evidence: "b" },
          { id: "generated_fixtures", evidence: "c" },
          // Only the maintainer decides these, whatever the judge marks.
          { id: "contract_change", fixable: true, evidence: "d" },
          { id: "startup_or_hot_path_cost", fixable: true, evidence: "e" },
          { id: "other", fixable: true, evidence: "no test drives the TRACE case" },
        ],
        confidence: "high",
      },
      { sha: "a".repeat(40), date: "2026-12-10T00:00:00Z" },
    );
    assert.deepEqual(
      out.concerns.map((c) => [c.id, c.fixable]),
      [
        ["parity_gap_left", true],
        ["cache_semantics", false],
        ["other", false],
        ["generated_fixtures", false],
        ["contract_change", false],
        ["startup_or_hot_path_cost", false],
        ["other", true],
      ],
    );
    assert.equal(out.fixable_count, 2);
    assert.equal(
      out.fixable,
      "- `parity_gap_left`: prod-server.ts:2719 @\u2060james\n- `other`: no test drives the TRACE case",
    );
    // The rest, for the send-back comment to keep for a person.
    assert.equal(out.unfixable.split("\n").length, out.concern_count - out.fixable_count);
    assert.ok(out.unfixable.startsWith("- `cache_semantics`: a"));
    assert.equal(out.next_ref, "a".repeat(40));
    assert.match(out.report, /7 concern\(s\): .*, 2 the fix can address\. Confidence: high\./);
    assert.match(out.report, /Checked against Next\.js canary aaaaaaaaaa\./);
    // No canary commit, or one that isn't a SHA, names none.
    assert.equal(normalize({ concerns: [] }, { sha: "HEAD" }).next_ref, "");
    assert.equal(normalize({ concerns: [] }).fixable_count, 0);
  });

  void it("lists every fixable concern it counts within the output's limit", () => {
    const longest = CONCERNS.reduce((a, b) => (a.length > b.length ? a : b));
    const out = normalize({
      kind: "parity_fix",
      scope: "contained",
      concerns: Array.from({ length: 30 }, () => ({
        id: longest === "test_hooks_or_internal_apis" ? longest : "parity_gap_left",
        fixable: true,
        evidence: "x".repeat(2000),
      })),
    });
    // Evidence full of mentions grows as they're neutralized: the cut comes after.
    const mentions = normalize({
      concerns: [{ id: "other", fixable: true, evidence: "@a ".repeat(1000) }],
    }).concerns[0].evidence;
    assert.ok(mentions.length <= 600, String(mentions.length));
    const limit = judgeSpec.template.outputs.find((o) => o.name === "fixable").truncate;
    assert.equal(judgeSpec.template.outputs.find((o) => o.name === "unfixable").truncate, limit);
    assert.ok(out.fixable.length <= limit, `${out.fixable.length} > ${limit}`);
    assert.equal(out.fixable.split("\n").length, out.fixable_count);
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
    const outputs = Object.fromEntries(judgeSpec.template.outputs.map((o) => [o.name, o]));
    for (const name of ["fixable_count", "fixable", "next_ref"]) assert.ok(outputs[name], name);
    // Judge text that reaches a comment or a prompt is marked as from outside.
    assert.equal(outputs.fixable.untrusted, true);
    assert.equal(outputs.unfixable.untrusted, true);
    // Work the author can move to its own pull request, or a canary behaviour they can match, is
    // theirs to settle.
    for (const id of ["out_of_scope_change", "diverges_from_next"]) assert.ok(FIXABLE.has(id), id);
    // Follow-ups come from Alcora's own tool (the step's reserved follow_ups), never the answer.
    assert.equal(outputs.follow_ups, undefined);
    const judgePhase = judgeSpec.template.phases.find((p) => p.agent);
    assert.equal(judgePhase.agent.followUps, true);
    assert.deepEqual(outputs.concerns.fields, ["id", "fixable", "evidence"]);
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
        () =>
          execFileSync("node", [script, "--out", dir], {
            cwd: dir,
            stdio: "pipe",
          }),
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
      // No canary clone: it fails rather than judge without Next.js.
      assert.throws(
        () =>
          execFileSync("node", [script, "--out", out], {
            cwd: dir,
            stdio: "pipe",
          }),
        /Next\.js canary isn't at \.nextjs-ref/,
      );
      // Its folders with no repository of their own, or a broken one, aren't a clone: git
      // would find the checkout's repository above them and call vinext's commit canary's.
      for (const folder of ["packages/next/src", "test/e2e", "test/unit"])
        mkdirSync(path.join(dir, ".nextjs-ref", folder), { recursive: true });
      assert.throws(
        () =>
          execFileSync("node", [script, "--out", out], {
            cwd: dir,
            stdio: "pipe",
          }),
        /isn't a clean clone of vercel\/next\.js's canary \(it is inside the repository at /,
      );
      mkdirSync(path.join(dir, ".nextjs-ref", ".git"));
      assert.throws(
        () =>
          execFileSync("node", [script, "--out", out], {
            cwd: dir,
            stdio: "pipe",
          }),
        /isn't a clean clone of vercel\/next\.js's canary/,
      );
      rmSync(path.join(dir, ".nextjs-ref"), { recursive: true, force: true });
      // One over a week old means setup stopped refreshing it.
      addCanary(dir, "2026-01-01T00:00:00Z");
      assert.throws(
        () =>
          execFileSync("node", [script, "--out", out], {
            cwd: dir,
            stdio: "pipe",
          }),
        /over 7 days old/,
      );
      rmSync(path.join(dir, ".nextjs-ref"), { recursive: true, force: true });
      const canary = addCanary(dir);
      // Only vercel/next.js's canary as fetched, with nothing changed in what the judge reads.
      const ref = path.join(dir, ".nextjs-ref");
      const refGit = (...args) => execFileSync("git", ["-C", ref, ...args], { encoding: "utf8" });
      const refused = (why) =>
        assert.throws(
          () =>
            execFileSync("node", [script, "--out", out], {
              cwd: dir,
              stdio: "pipe",
            }),
          why,
        );
      refGit("remote", "set-url", "origin", "https://github.com/someone/next.js");
      refused(/its origin is https:\/\/github\.com\/someone\/next\.js/);
      refGit("remote", "set-url", "origin", "https://github.com/vercel/next.js.git");
      writeFileSync(path.join(ref, "test/e2e/x.ts"), "export const changed = 1;\n");
      refused(/files changed or added: .*test\/e2e\/x\.ts/);
      refGit("checkout", "-q", "--", "test/e2e/x.ts");
      writeFileSync(path.join(ref, "packages/next/src/planted.ts"), "export {};\n");
      refused(/files changed or added: .*planted\.ts/);
      rmSync(path.join(ref, "packages/next/src/planted.ts"));
      execFileSync("git", [
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "-C",
        ref,
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "local",
      ]);
      refused(/isn't origin\/canary/);
      refGit("reset", "-q", "--hard", "refs/remotes/origin/canary");
      execFileSync("node", [script, "--out", out], { cwd: dir });
      const heads = [12, 13].map((n) => git("rev-parse", `refs/alcora/pulls/${n}/head`)).join(", ");
      assert.deepEqual(JSON.parse(readFileSync(path.join(out, "pulls.json"), "utf8")), {
        first: 12,
        heads,
      });
      assert.equal(JSON.parse(readFileSync(path.join(out, "next-ref.json"), "utf8")).sha, canary);
      const change = readFileSync(path.join(out, "change.md"), "utf8");
      assert.match(change, /^# The change \(untrusted/);
      assert.ok(change.includes(`Next.js canary is in \`.nextjs-ref\` at commit ${canary}`));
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
      addCanary(dir);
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
        assert.ok(
          workflow.edges.filter((e) => e[0] === id).every((e) => e[2] === on),
          `${id} holds on its other branch`,
        );
      at = next(id, on);
    }
    // Both judges start side by side, and the questions after them wait for both.
    assert.deepEqual(
      workflow.edges.filter((e) => e[0] === "is_guarded").map((e) => e[1]),
      JUDGES,
    );
    assert.deepEqual(
      workflow.edges.filter((e) => e[1] === "same_basis").map((e) => e[0]),
      JUDGES,
    );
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
      { path: "steps.count.outputs.unmatched", op: ">", value: "350", field: "lines" },
      { path: "steps.count.outputs.complete", op: "is_false", value: "" },
    ]);
    assert.ok(workflow.dependencies["alcora/count-changes-by-path"]);
  });

  void it("merges only when no dependency is added and both judges' answers need no person", () => {
    const line = [];
    const on = {
      adds_dep: "no",
      call_waiting: "no",
      has_fixable: "no",
      has_concerns: "no",
      is_big: "no",
    };
    for (let at = next("judge_parity", undefined); at !== "again"; at = next(at, on[at] ?? "yes")) {
      assert.ok(at, "the line ends before Check merge state again");
      line.push(at);
      // Every other branch asks a maintainer, but the fixable question's yes, which sends the
      // change back, the size question's, which asks its own, and a basis the judges don't share.
      const others = workflow.edges.filter((e) => e[0] === at && e[2] !== (on[at] ?? "yes"));
      if (at === "same_basis") assert.deepEqual(others, [], `${at} holds on its other branch`);
      else if (at !== "has_fixable" && at !== "is_big")
        assert.deepEqual(
          others.map((e) => e[1]),
          ["ask_call"],
          `${at} asks a maintainer on its other branch`,
        );
      const asked = new Set();
      // The size question asks Count changes by path, and the maintainer's call the issue's labels.
      if (at === "is_big" || at === "call_waiting") continue;
      for (const c of node(at).config.conditions) {
        const [, judge, name] =
          /^steps\.(judge_parity|judge_scope)\.outputs\.(\w+)$/.exec(c.path) ?? [];
        const output = judgeOutputs[name];
        assert.ok(output, c.path);
        asked.add(judge);
        if (output.type === "enum" && !c.value.startsWith("{{"))
          for (const value of c.value.split(/,\s*/))
            assert.ok(
              output.values.some((v) => v.value === value),
              `${c.path} ${value}`,
            );
        if (output.type === "boolean") assert.equal(c.value, "true");
      }
      // Every question asks both judges, but the dependency check, which is the same in both
      // (found without the model), and the per-judge proof questions, which come in pairs.
      if (
        !["adds_dep", "is_proved", "is_proved_scope", "shows_next", "shows_next_scope"].includes(at)
      )
        assert.deepEqual(
          [...asked].sort((a, b) => a.localeCompare(b)),
          JUDGES,
          at,
        );
    }
    assert.deepEqual(line, [
      "same_basis",
      "adds_dep",
      "call_waiting",
      "has_fixable",
      "has_concerns",
      "is_kind",
      "in_scope",
      "is_proved",
      "is_proved_scope",
      "shows_next",
      "shows_next_scope",
      "is_sure",
      "is_big",
    ]);
    // The two answers count together only when both judges read the same heads, each with canary.
    assert.deepEqual(node("same_basis").config.conditions, [
      {
        path: "steps.judge_scope.outputs.heads",
        op: "==",
        value: "{{steps.judge_parity.outputs.heads}}",
      },
      { path: "steps.judge_parity.outputs.heads", op: "not_empty", value: "" },
      // Each sandbox refreshes canary on its own, so the two may read different canary commits.
      { path: "steps.judge_parity.outputs.next_ref", op: "not_empty", value: "" },
      { path: "steps.judge_scope.outputs.next_ref", op: "not_empty", value: "" },
    ]);
    assert.deepEqual(node("adds_dep").config.conditions, [
      { path: "steps.judge_parity.outputs.dependencies_added", op: "not_empty", value: "" },
    ]);
    // Each judge's kind has to be one that needs no person; they may name different ones.
    assert.deepEqual(
      node("is_kind").config.conditions,
      JUDGES.map((id) => ({
        path: `steps.${id}.outputs.kind`,
        op: "one_of",
        value: "parity_fix, bug_fix, tests_docs, perf",
      })),
    );
    assert.equal(node("is_kind").config.mode, "all");
    assert.equal(node("has_concerns").config.mode, "any");
    assert.equal(node("has_fixable").config.mode, "any");
    for (const [a, b] of [
      ["is_proved", "is_proved_scope"],
      ["shows_next", "shows_next_scope"],
    ])
      assert.deepEqual(
        node(b).config.conditions,
        node(a).config.conditions.map((c) => ({
          ...c,
          path: c.path.replace("judge_parity", "judge_scope"),
        })),
      );
    assert.deepEqual(node("is_sure").config.conditions, [
      { path: "steps.judge_parity.outputs.confidence", op: "==", value: "high" },
      { path: "steps.judge_scope.outputs.confidence", op: "==", value: "high" },
    ]);
    // When the dependency check didn't run, its default is a line, not an empty list, so it holds.
    assert.ok(judgeOutputs.dependencies_added.default.length > 0);
  });

  void it("gives each judge the pull requests Check merge state read, its lens, and the snapshot", () => {
    for (const id of JUDGES) {
      const judge = node(id).config;
      assert.equal(judge.template, "vinext/merge-judge");
      assert.equal(judge.pull, "{{steps.check.outputs.pulls}}");
      assert.equal(judge.base, undefined);
      assert.equal(judge.start, "snapshot");
      const lens = id.replace("judge_", "");
      assert.equal(
        judge.prompt,
        judgeSpec.template.defaults.prompt.replace("Your lens: parity.", `Your lens: ${lens}.`),
      );
    }
    assert.equal(judgeSpec.template.needsBase, false);
    assert.deepEqual(judgeSpec.template.starts, ["snapshot", "setup"]);
    // The project's setup commands, which keep the canary clone, run before the diff.
    assert.deepEqual(judgeSpec.template.phases[0], {
      id: "setup",
      label: "Setup",
      builtin: "setup",
    });
    assert.doesNotMatch(JSON.stringify(judgeSpec.template.defaults), /steps\./);
    const steps = new Set(workflow.nodes.map((n) => n.id));
    for (const [, id] of JSON.stringify(workflow.nodes).matchAll(/steps\.(\w+)\./g))
      assert.ok(steps.has(id), id);
  });

  void it("sends fixable concerns back with one comment and a move Address PR review takes", () => {
    assert.deepEqual(
      workflow.nodes.filter((n) => /comment/.test(n.kind)).map((n) => n.id),
      ["say_concerns"],
    );
    // At most two send-backs, counted without the model; a third holds for a maintainer.
    // Even beside concerns only a person decides: those still hold the change once these are
    // addressed, and the person sees a change with the rest fixed.
    assert.equal(next("has_fixable", "yes"), "can_send");
    assert.ok(!workflow.nodes.some((n) => n.id === "all_fixable"));
    // Counted on the issue, so it holds whichever pull requests remain.
    // The judges see the labels too: a send-back whose comment is gone makes nothing fixable.
    for (const id of JUDGES)
      assert.ok(
        node(id).config.prompt.endsWith(
          "The issue's labels: {{ trigger.issue.labels | default:(none) }}",
        ),
        id,
      );
    assert.deepEqual(node("can_send").config.conditions, [
      { path: "trigger.issue.labels", op: "not_one_of", value: SENT_THRICE, each: "all" },
    ]);
    assert.equal(next("can_send", "no"), "has_concerns");
    // Who has the change is read again after the judges, as before a merge.
    assert.equal(next("can_send", "yes"), "recheck");
    assert.equal(node("recheck").kind, "pulls.mergeable");
    assert.equal(next("recheck", "yes"), "free_to_send");
    // And the change is still at the heads the judges read: a push meanwhile isn't sent back.
    assert.deepEqual(node("free_to_send").config, {
      mode: "all",
      conditions: [
        ...JSON.parse(
          JSON.stringify(node("still_free").config.conditions).replaceAll(
            "steps.again.",
            "steps.recheck.",
          ),
        ),
        {
          path: "steps.recheck.outputs.pulls",
          op: "one_of",
          value: "{{ steps.judge_parity.outputs.heads }}",
          each: "all",
          field: "head_sha",
        },
        // Exactly the pull requests Check merge state read: none left out or added since.
        {
          path: "steps.check.outputs.pulls",
          op: "==",
          value: "{{ steps.recheck.outputs.pulls | json }}",
        },
      ],
    });
    assert.equal(next("free_to_send", "yes"), "say_concerns");
    const say = node("say_concerns").config;
    assert.deepEqual(
      [say.target, say.pull, say.mode],
      ["ref", "{{ steps.judge_parity.outputs.first_pull }}", "new"],
    );
    assert.ok(say.body.startsWith(SENT_BACK_HEADING));
    for (const id of JUDGES) assert.ok(say.body.includes(`{{ steps.${id}.outputs.fixable }}`), id);
    // A mixed answer's concerns for a person go in the comment too, each judge's under a heading
    // the skill counts without the model, so they hold the change after it comes back.
    for (const [id, lens] of [
      ["judge_parity", "parity"],
      ["judge_scope", "scope"],
    ])
      assert.ok(
        say.body.includes(
          `{{#if steps.${id}.outputs.unfixable}}#### For a person: ${lens} judge\n\n`,
        ) && say.body.includes(`{{ steps.${id}.outputs.unfixable }}`),
        id,
      );
    // Those concerns mark the issue, which holds every later run before the judges, whichever
    // pull requests remain, until a maintainer takes the label off.
    assert.equal(next("say_concerns", undefined), "some_for_person");
    assert.deepEqual(
      node("some_for_person").config.conditions,
      JUDGES.map((id) => ({
        path: `steps.${id}.outputs.concern_count`,
        op: ">",
        value: `{{steps.${id}.outputs.fixable_count}}`,
      })),
    );
    assert.equal(node("some_for_person").config.mode, "any");
    assert.equal(next("some_for_person", "yes"), "mark_for_person");
    assert.equal(next("some_for_person", "no"), "sent_twice_before");
    assert.deepEqual(node("mark_for_person").config, {
      target: "issue",
      labels: [MAINTAINER_CALL],
    });
    assert.equal(next("mark_for_person", undefined), "sent_twice_before");
    // The first send-back marks the issue sent back; the second, sent back twice; the third,
    // sent back three times, which Sent back fewer than three times? stops at.
    assert.deepEqual(node("sent_twice_before").config.conditions, [
      { path: "trigger.issue.labels", op: "one_of", value: SENT_TWICE, each: "any" },
    ]);
    assert.equal(next("sent_twice_before", "yes"), "mark_thrice");
    assert.equal(next("sent_twice_before", "no"), "sent_before");
    assert.deepEqual(node("mark_thrice").config, { target: "issue", labels: [SENT_THRICE] });
    assert.deepEqual(node("sent_before").config.conditions, [
      { path: "trigger.issue.labels", op: "one_of", value: SENT_BACK, each: "any" },
    ]);
    assert.equal(next("sent_before", "yes"), "mark_twice");
    assert.equal(next("sent_before", "no"), "mark_sent");
    assert.deepEqual(node("mark_twice").config, { target: "issue", labels: [SENT_TWICE] });
    assert.deepEqual(node("mark_sent").config, { target: "issue", labels: [SENT_BACK] });
    for (const id of ["mark_thrice", "mark_twice", "mark_sent"])
      assert.equal(next(id, undefined), "send_back");
    const back = node("send_back").config;
    assert.equal(back.state, "ist_change_review");
    assert.deepEqual(back.onlyFrom, ["ist_change_ready"]);
    assert.ok(back.note.includes("{{ steps.say_concerns.outputs.url }}"));
    // Address PR review takes exactly this move, by its note's start.
    const trigger = addressNode("judge_sent").config;
    assert.deepEqual(
      [trigger.from, trigger.to, trigger.movedBy],
      [["ist_change_ready"], ["ist_change_review"], "workflow"],
    );
    const prefix = addressNode("judge_note").config.conditions[0];
    assert.deepEqual([prefix.path, prefix.op], ["trigger.state.note", "starts_with"]);
    assert.ok(back.note.startsWith(prefix.value));
  });

  void it("asks a maintainer before merging a change over the size limit the judges would merge", () => {
    // The judges run whatever the change's size: only an answer that would merge meets the limit.
    assert.equal(
      workflow.edges.some((e) => e[1] === "is_big" && e[0] !== "is_sure"),
      false,
    );
    assert.deepEqual(
      workflow.edges.filter((e) => e[0] === "is_big").map((e) => [e[2], e[1]]),
      [
        ["no", "again"],
        ["yes", "ask_size"],
      ],
    );
    const ask = node("ask_size");
    assert.equal(ask.kind, "logic.ask");
    assert.deepEqual(
      ask.config.actions.map((a) => a.key),
      ["merge", "leave"],
    );
    // Only Merge it goes on, to the same takeover check as any merge; Leave it and no answer stop.
    assert.deepEqual(
      workflow.edges.filter((e) => e[0] === "ask_size"),
      [["ask_size", "again", "merge"]],
    );
    // It shows the count, whether it was whole, and both judges' answers and reports.
    const body = ask.config.body;
    assert.match(
      body,
      /\{\{ steps\.count\.outputs\.unmatched \| tally:source line,additions,deletions/,
    );
    assert.match(body, /\{\{#unless steps\.count\.outputs\.complete\}\}/);
    for (const id of JUDGES) {
      assert.ok(body.includes(`{{ steps.${id}.outputs.kind |`), id);
      assert.ok(body.includes(`{{ steps.${id}.outputs.report | truncate:8000 }}`), id);
    }
    assert.ok(ask.config.fields.length >= 1);
  });

  void it("asks a maintainer whenever the judges leave the change to one", () => {
    // Every question after the judges that leaves the change to a maintainer asks one, and so does
    // a maintainer's call an earlier send-back left.
    assert.deepEqual(
      workflow.edges
        .filter((e) => e[1] === "ask_call")
        .map((e) => `${e[0]}:${e[2]}`)
        .sort((a, b) => a.localeCompare(b)),
      [
        "adds_dep:yes",
        "call_waiting:yes",
        "has_concerns:yes",
        "in_scope:no",
        "is_kind:no",
        "is_proved_scope:no",
        "is_proved:no",
        "is_sure:no",
        "shows_next_scope:no",
        "shows_next:no",
      ],
    );
    // Only answers both judges gave on the same heads and canary reach the question.
    assert.equal(next("same_basis", "yes"), "adds_dep");
    assert.equal(next("adds_dep", "no"), "call_waiting");
    // A concern the author could fix still goes back first, unless a maintainer's call waits.
    assert.equal(next("call_waiting", "no"), "has_fixable");
    assert.deepEqual(node("call_waiting").config.conditions, [
      { path: "trigger.issue.labels", op: "one_of", value: MAINTAINER_CALL, each: "any" },
    ]);
    // The label no longer stops the run before the judges: they judge it, then a maintainer decides.
    assert.ok(node("unassigned").config.conditions.every((c) => c.path !== "trigger.issue.labels"));
    const ask = node("ask_call");
    assert.equal(ask.kind, "logic.ask");
    assert.deepEqual(
      ask.config.actions.map((a) => a.key),
      ["merge", "leave"],
    );
    // Only Merge it goes on, to the same takeover check as any merge; Leave it and no answer stop.
    assert.deepEqual(
      workflow.edges.filter((e) => e[0] === "ask_call"),
      [["ask_call", "again", "merge"]],
    );
    // It shows each judge's answers, the dependencies, the count and both reports.
    const body = ask.config.body;
    for (const id of JUDGES) {
      for (const name of [
        "kind",
        "scope",
        "tested",
        "next_reference",
        "concern_count",
        "fixable_count",
        "confidence",
      ])
        assert.ok(body.includes(`{{ steps.${id}.outputs.${name}`), `${id} ${name}`);
      assert.ok(body.includes(`{{ steps.${id}.outputs.report | truncate:8000 }}`), id);
    }
    assert.match(body, /\{\{ steps\.judge_parity\.outputs\.dependencies_added \| list/);
    assert.match(body, /\{\{ steps\.count\.outputs\.unmatched \| tally:source line/);
    assert.ok(ask.config.fields.length >= 1);
  });

  void it("merges what the first Check merge state read, and stalls a change merged part way", () => {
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
    assert.equal(next("is_sure", "yes"), "is_big");
    assert.equal(next("is_big", "no"), "again");
    assert.equal(next("again", "yes"), "still_free");
    assert.equal(next("is_partial", "yes"), "stall_partial");
    assert.match(node("stall_partial").config.note, /steps\.merge\.outputs\.problem/);
  });
});

void describe("the workflows' templates", () => {
  // A step's outputs aren't open: Alcora refuses a path below one, such as a list index.
  void it("read no path below a step's output", () => {
    for (const w of [workflow, address])
      for (const [, inner] of JSON.stringify(w.nodes).matchAll(/\{\{([^}]*)\}\}/g)) {
        const name = inner
          .replace(/^\s*[#/]?(if|each|unless)?\s*/, "")
          .split("|")[0]
          .trim();
        if (name.startsWith("steps."))
          assert.match(name, /^steps\.\w+\.(outputs\.\w+|status)$/, inner);
      }
  });
});

void describe("Address PR review takes back what the merge judge sent", () => {
  const edgesFrom = (id) => address.edges.filter((e) => e[0] === id);

  void it("starts on the merge judge's move, and stops when a person has the change", () => {
    assert.equal(addressNode("judge_sent").kind, "trigger.issue_state");
    assert.deepEqual(edgesFrom("judge_sent"), [["judge_sent", "judge_note"]]);
    assert.deepEqual(edgesFrom("judge_note"), [["judge_note", "judge_state", "yes"]]);
    assert.equal(addressNode("judge_state").kind, "pulls.mergeable");
    // It reads who has the change whether it merges now or not.
    assert.deepEqual(edgesFrom("judge_state"), [["judge_state", "judge_free"]]);
    assert.deepEqual(
      addressNode("judge_free").config.conditions.map((c) => [
        c.path,
        c.field,
        c.op,
        c.value,
        c.each,
      ]),
      [
        ["steps.judge_state.outputs.issue", "assignees", "empty", "", undefined],
        ["steps.judge_state.outputs.issue", "state", "==", "ist_change_review", undefined],
        ["steps.judge_state.outputs.issue", "confidential", "is_false", "", undefined],
        ["steps.judge_state.outputs.pulls", undefined, "not_empty", "", undefined],
        ["steps.judge_state.outputs.pulls", "assignees", "empty", "", "all"],
      ],
    );
    assert.deepEqual(edgesFrom("judge_free"), [["judge_free", "judge_address", "yes"]]);
  });

  void it("continues the change's sandbox, reading only the comment the note names", () => {
    const step = addressNode("judge_address").config;
    assert.equal(step.template, "alcora/implement-change");
    assert.equal(step.mainSkill, "local/implement-change");
    assert.equal(step.start, "continue");
    // The pull requests as they are now, not as the move named them: a queued run starts later.
    assert.equal(step.pull, "{{steps.judge_state.outputs.pulls}}");
    // It reads the comment the note names through the GitHub API.
    assert.deepEqual(step.github, { read: true, push: true });
    assert.match(
      step.prompt,
      /<untrusted-note>\n\{\{ trigger\.state\.note \}\}\n<\/untrusted-note>/,
    );
    assert.match(step.prompt, /Read only that comment/);
    assert.match(step.prompt, /author is `alcora-dev\[bot\]`/);
    // The project's guidance, main skill and approver policy apply to it as to the first round.
    for (const id of ["address", "answer_rest", "judge_address"]) {
      assert.deepEqual(addressNode(id).vars, { guidance: "guidance", mainSkill: "main_skill" });
    }
    assert.ok(address.variables.some((v) => v.key === "main_skill"));
    assert.deepEqual(addressNode("judge_approvals").vars, { approvedBy: "approvers" });
    assert.deepEqual(addressNode("approvals").vars, { approvedBy: "approvers" });
  });

  void it("posts the answer, makes an unchanged change ready again, and stalls what needs a person", () => {
    assert.deepEqual(
      edgesFrom("judge_address").map((e) => [e[2], e[1]]),
      [
        ["changed", "judge_reply"],
        ["no_change", "judge_reply"],
        ["no_change", "judge_silent"],
        ["needs_human", "judge_stall"],
        ["flaky", "judge_stall"],
        ["superseded", "judge_stall"],
        ["close", "judge_stall"],
      ],
    );
    const reply = addressNode("judge_reply");
    assert.deepEqual([reply.config.target, reply.config.mode], ["ref", "new"]);
    // On the pull request the step continued, which Alcora names.
    assert.equal(reply.config.pull, "{{ steps.judge_address.outputs.pull_request | number }}");
    assert.equal(reply.condition.path, "steps.judge_address.outputs.reply");
    // Ready again only once the answer is posted, so the judges never read the change without it.
    assert.deepEqual(edgesFrom("judge_reply"), [["judge_reply", "judge_again"]]);
    // Who has the change is read again first: the sandbox may have waited days for an answer.
    assert.equal(addressNode("judge_again").kind, "pulls.mergeable");
    assert.deepEqual(addressNode("judge_again").condition, addressNode("judge_ready").condition);
    assert.deepEqual(edgesFrom("judge_again"), [["judge_again", "judge_still", "yes"]]);
    assert.deepEqual(
      addressNode("judge_still").config.conditions,
      JSON.parse(
        JSON.stringify(addressNode("judge_free").config.conditions).replaceAll(
          "steps.judge_state.",
          "steps.judge_again.",
        ),
      )
        .filter((c) => c.op !== "not_empty")
        .concat({
          // The same pull requests at the same heads as before the sandbox ran: a push to any
          // of them, side by side or stacked, waits for its review instead.
          path: "steps.judge_state.outputs.pulls",
          op: "==",
          value: "{{ steps.judge_again.outputs.pulls | json }}",
        }),
    );
    // And its reviews still approve its heads, the whole stack's: a push meanwhile needs review.
    assert.deepEqual(edgesFrom("judge_still"), [["judge_still", "judge_approvals", "yes"]]);
    assert.equal(addressNode("judge_approvals").kind, "pulls.check_approvals");
    assert.deepEqual(addressNode("judge_approvals").config, {
      pull: "{{ steps.judge_address.outputs.pull_request | number }}",
      approvedBy: addressNode("approvals").config.approvedBy,
    });
    assert.deepEqual(edgesFrom("judge_approvals"), [["judge_approvals", "judge_stack", "yes"]]);
    assert.deepEqual(addressNode("judge_stack").config, {
      mode: "all",
      conditions: [{ path: "steps.judge_approvals.outputs.stack_ready", op: "==", value: "true" }],
    });
    assert.deepEqual(
      address.edges.filter((e) => e[1] === "judge_ready"),
      [["judge_stack", "judge_ready", "yes"]],
    );
    // Changing nothing and answering nothing needs a person.
    assert.deepEqual(addressNode("judge_silent").config.conditions, [
      { path: "steps.judge_address.outputs.reply", op: "empty", value: "" },
    ]);
    assert.deepEqual(edgesFrom("judge_silent"), [["judge_silent", "judge_stall", "yes"]]);
    assert.deepEqual(addressNode("judge_ready").condition, {
      path: "steps.judge_address.outputs.branch",
      op: "==",
      value: "no_change",
    });
    const ready = addressNode("judge_ready").config;
    assert.deepEqual([ready.state, ready.onlyFrom], ["ist_change_ready", ["ist_change_review"]]);
    assert.deepEqual(edgesFrom("judge_stall"), [["judge_stall", "to_stalled"]]);
    assert.ok(
      addressNode("to_stalled").config.note.includes("{{ steps.judge_stall.outputs.note }}"),
    );
    const steps = new Set(address.nodes.map((n) => n.id));
    for (const [, id] of JSON.stringify(address.nodes).matchAll(/steps\.(\w+)\./g))
      assert.ok(steps.has(id), id);
  });
});
