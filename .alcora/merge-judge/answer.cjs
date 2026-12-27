#!/usr/bin/env node
/**
 * Takes the judge's answer from its transcript: the last ```json block of its
 * final message, which it has only when it finished. Writes answer.json, whose
 * fields are the step's outputs the workflow's questions test. What isn't one
 * of the answer's values reads as the answer that sends the fix to a person:
 * kind `other`, scope `beyond`, not tested, no Next.js reference, confidence
 * `low`, and a concern for each part it got wrong, a missing concerns list too.
 * A concern is fixable only when the judge said `fixable: true` and its id is
 * one the change's author can settle (FIXABLE): the ones it added for a wrong
 * answer, any it didn't mark, and the kinds only the maintainer decides need a
 * person. Follow-ups aren't in the answer: the agent suggests them with
 * Alcora's follow-up tool. The report
 * names the Next.js canary commit the judge read, from prepare.cjs's
 * next-ref.json beside it.
 *
 *   node answer.cjs --transcript <judge.jsonl> --out <dir>
 *
 * Exits 1 when the judge didn't finish or its last block isn't JSON.
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const KINDS = [
  "parity_fix",
  "bug_fix",
  "tests_docs",
  "refactor",
  "perf",
  "feature",
  "behaviour_change",
  "security",
  "other",
];
const SCOPES = ["contained", "beyond"];
const CONFIDENCE = ["high", "medium", "low"];
const CONCERNS = [
  "diverges_from_next",
  "contract_change",
  "startup_or_hot_path_cost",
  "hidden_state_or_heuristics",
  "extra_machinery",
  "test_hooks_or_internal_apis",
  "patches_dependencies",
  "generated_fixtures",
  "parity_gap_left",
  "out_of_scope_change",
  "cache_semantics",
  "other",
];
/** The concerns the change's author can settle; the rest need the maintainer's decision. */
const FIXABLE = new Set([
  "diverges_from_next",
  "extra_machinery",
  "test_hooks_or_internal_apis",
  "generated_fixtures",
  "parity_gap_left",
  "out_of_scope_change",
  "other",
]);
const MAX_CONCERNS = 20;

function fail(message) {
  console.error(`answer: ${message}`);
  process.exit(1);
}

/** Text on one line, cut short, with `@` before a name mentioning nobody. */
const oneLine = (text, n) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/@(?=[A-Za-z0-9])/g, "@\u2060")
    .slice(0, n);

/** An id as words: `parity_gap_left` is "parity gap left". */
const words = (id) => id.replaceAll("_", " ");

/**
 * The answer as the step's outputs: every value one the questions know, or the
 * one that sends the fix to a person. `nextRef` is the canary commit the judge
 * read (`{ sha, date }`), when prepare.cjs found one.
 */
function normalize(answer, nextRef = null) {
  const concerns = [];
  const add = (id, evidence, fixable = false) =>
    concerns.push({ id, fixable, evidence: oneLine(evidence, 600) || "No evidence given." });
  // Not answering is a concern: no list, or an entry that isn't one.
  const given = Array.isArray(answer.concerns) ? answer.concerns : [];
  if (!Array.isArray(answer.concerns))
    add(
      "other",
      `The judge gave no list of concerns (${oneLine(JSON.stringify(answer.concerns ?? null), 80)}).`,
    );
  for (const c of given.slice(0, MAX_CONCERNS)) {
    if (!c || (typeof c !== "object" && typeof c !== "string")) {
      add("other", `The judge gave a concern that isn't one (${oneLine(JSON.stringify(c), 80)}).`);
      continue;
    }
    const item = typeof c === "object" ? c : { evidence: c };
    const known = CONCERNS.includes(item.id);
    add(
      known ? item.id : "other",
      known || !item.id ? item.evidence : `${item.id}: ${item.evidence ?? ""}`,
      known && FIXABLE.has(item.id) && item.fixable === true,
    );
  }
  if (given.length > MAX_CONCERNS)
    add("other", `${given.length - MAX_CONCERNS} more concerns left out`);
  const kind = KINDS.includes(answer.kind) ? answer.kind : "other";
  const scope = SCOPES.includes(answer.scope) ? answer.scope : "beyond";
  const confidence = CONFIDENCE.includes(answer.confidence) ? answer.confidence : "low";
  if (!KINDS.includes(answer.kind))
    add(
      "other",
      `The judge gave no kind the workflow knows (${oneLine(answer.kind, 80) || "none"}).`,
    );
  if (!SCOPES.includes(answer.scope))
    add(
      "other",
      `The judge gave no scope the workflow knows (${oneLine(answer.scope, 80) || "none"}).`,
    );
  const report = String(answer.report ?? "").trim();
  const fixable = concerns.filter((c) => c.fixable);
  const sha = /^[0-9a-f]{40}$/.test(String(nextRef?.sha ?? "")) ? nextRef.sha : "";
  return {
    kind,
    scope,
    tested: answer.tested === true,
    next_reference: answer.next_reference === true,
    concerns,
    concern_count: concerns.length,
    fixable_count: fixable.length,
    // Markdown for the comment that sends them back: each one's id and evidence.
    fixable: fixable.map((c) => `- \`${c.id}\`: ${c.evidence}`).join("\n"),
    unfixable: concerns
      .filter((c) => !c.fixable)
      .map((c) => `- \`${c.id}\`: ${c.evidence}`)
      .join("\n"),
    next_ref: sha,
    confidence,
    report: [
      report.replace(/@(?=[A-Za-z0-9])/g, "@\u2060") || "_The judge wrote no report._",
      "",
      // Plain words, no italics or ids: an underscore in one can start emphasis in a renderer.
      `Kind: ${words(kind)}. Scope: ${scope}. ${answer.tested === true ? "Tested" : "Not tested"}. ${answer.next_reference === true ? "Next.js reference found" : "No Next.js reference"}. ${concerns.length} concern(s)${concerns.length ? `: ${[...new Set(concerns.map((c) => words(c.id)))].join(", ")}` : ""}${fixable.length ? `, ${fixable.length} the fix can address` : ""}. Confidence: ${confidence}. ${sha ? `Checked against Next.js canary ${sha.slice(0, 10)}. ` : ""}Judged by an AI agent from untrusted pull requests, so it may be wrong.`,
    ].join("\n"),
  };
}

module.exports = { normalize, KINDS, SCOPES, CONCERNS, FIXABLE };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) opts[argv[i].replace(/^--/, "")] = argv[i + 1];
  if (!opts.transcript || !opts.out) fail("--transcript and --out are required");

  // The agent's final answer: the text of its `result` message. A run that
  // stopped (an error, or its budget spent) has none worth reading.
  let result = null;
  for (const line of fs.readFileSync(opts.transcript, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const message = JSON.parse(line);
      if (message.type === "result") result = message;
    } catch {}
  }
  if (!result) fail("the judge's transcript has no result: it didn't finish");
  if (result.is_error || result.subtype !== "success" || typeof result.result !== "string")
    fail(`the judge didn't finish (${result.subtype ?? "an error"})`);

  // The last ```json block, which has to parse. An earlier one isn't taken
  // instead, as it may be text the judge quoted from a pull request.
  const last = [...result.result.matchAll(/```json\s*\n([\s\S]*?)```/g)].at(-1);
  let answer = null;
  try {
    answer = last ? JSON.parse(last[1]) : null;
  } catch {}
  if (!answer || typeof answer !== "object" || Array.isArray(answer))
    fail("the judge's last ```json block isn't an answer");

  let nextRef = null;
  try {
    nextRef = JSON.parse(fs.readFileSync(path.join(opts.out, "next-ref.json"), "utf8"));
  } catch {}
  const out = normalize(answer, nextRef);
  fs.writeFileSync(path.join(opts.out, "answer.json"), `${JSON.stringify(out, null, 2)}\n`);
  console.log(
    `${out.kind}, ${out.scope}, ${out.concern_count} concern(s), ${out.fixable_count} fixable, confidence ${out.confidence}`,
  );
}
