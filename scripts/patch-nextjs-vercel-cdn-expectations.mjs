#!/usr/bin/env node

/**
 * Run the `next start` assertions of Next.js tests whose deploy-mode branch
 * only describes Vercel's CDN.
 *
 * Usage:
 *   node scripts/patch-nextjs-vercel-cdn-expectations.mjs <nextjs-dir>
 *
 * vinext's custom deploy runs with `NEXT_TEST_MODE=deploy`, so `isNextDeploy`
 * is true. Some tests branch on it only because Vercel's routing layer
 * answers the request without invoking Next.js. vinext answers it like the
 * Next.js server does, so those tests should check what `next start` checks.
 *
 * - not-found-non-document: an image, font or manifest request to an unknown
 *   path gets Next.js's plain-text 404 (router-server.ts). In deploy mode the
 *   test expects the prerendered HTML not-found page that Vercel's CDN serves,
 *   and upstream marks that as a TODO to align.
 *
 * A file or branch that isn't there (another Next.js version) is left alone.
 * Safe to run more than once.
 */

import fs from "node:fs";
import path from "node:path";

const nextjsDir = process.argv[2];
if (!nextjsDir) {
  console.error("Usage: node scripts/patch-nextjs-vercel-cdn-expectations.mjs <nextjs-dir>");
  process.exit(1);
}

const PATCHES = [
  {
    file: "test/e2e/app-dir/not-found-non-document/not-found-non-document.test.ts",
    // Both subresource tests open their deploy branch with this comment.
    pattern: /if \(isNextDeploy\) \{(\s*\/\/ The build emits a prerendered not-found page)/g,
    replacement: "if (false /* vinext: Vercel CDN only */) {$1",
  },
];

for (const { file, pattern, replacement } of PATCHES) {
  const filePath = path.join(nextjsDir, file);
  if (!fs.existsSync(filePath)) continue;
  const source = fs.readFileSync(filePath, "utf8");
  const patched = source.replace(pattern, replacement);
  if (patched === source) continue;
  fs.writeFileSync(filePath, patched);
  console.log(`[patch-nextjs-vercel-cdn-expectations] patched ${file}`);
}
