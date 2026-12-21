#!/usr/bin/env node

/**
 * Run tests that Next.js expects to fail only on Vercel as ordinary tests.
 *
 * Usage:
 *   node scripts/patch-nextjs-vercel-only-failures.mjs <nextjs-dir>
 *
 * A few Next.js e2e tests invert their expectation in deploy mode, through
 * `isNextDeploy ? it.failing : it` or `// @gate !deploy`, because Vercel's
 * platform can't do what `next start` does. The vinext deploy suite runs in
 * deploy mode too, so when vinext behaves like `next start` Jest reports
 * "Failing test passed even though it was supposed to fail".
 *
 * This removes the inversion from the tests listed below, so they assert the
 * `next start` behaviour. The list is explicit on purpose: other deploy gates
 * describe limits that apply to any deployment (such as reading `.next/`
 * build output) and stay as upstream. Files or patterns missing from the
 * checkout are left alone, for older and newer Next.js versions. Safe to run
 * more than once.
 */

import fs from "node:fs";
import path from "node:path";

const VERCEL_ONLY_FAILURES = [
  {
    // Vercel's Proxy ignores the route's expire value, so past `expireTime`
    // it serves stale content instead of doing a blocking revalidation.
    file: "test/e2e/app-dir/expire-time/expire-time.test.ts",
    test: "should do a blocking revalidation when the cache entry has expired",
    from: "const itFailsWhenDeployed = isNextDeploy ? it.failing : it",
    to: "const itFailsWhenDeployed = it",
  },
  {
    // Vercel's filesystem lookup can't match an output path that keeps an
    // encoded slash. Removes only the `// @gate !deploy` line right above
    // this test.
    file: "test/e2e/app-dir/prerender-encoding/prerender-encoding.test.ts",
    test: "should preserve an encoded slash in an exact closed catch-all path",
    from: /^[ \t]*\/\/[ \t]*@gate !deploy[ \t]*\r?\n(?=[ \t]*it\('should preserve an encoded slash in an exact closed catch-all path')/m,
    to: "",
  },
];

const nextjsDir = process.argv[2];
if (!nextjsDir) {
  console.error("Usage: node scripts/patch-nextjs-vercel-only-failures.mjs <nextjs-dir>");
  process.exit(1);
}

for (const entry of VERCEL_ONLY_FAILURES) {
  const filePath = path.join(nextjsDir, entry.file);
  if (!fs.existsSync(filePath)) {
    console.log(`[patch-nextjs-vercel-only-failures] skipping ${entry.file}: not in this checkout`);
    continue;
  }
  const source = fs.readFileSync(filePath, "utf8");
  const patched = source.replace(entry.from, entry.to);
  if (patched === source) continue;
  fs.writeFileSync(filePath, patched);
  console.log(
    `[patch-nextjs-vercel-only-failures] ${entry.file}: "${entry.test}" runs as an ordinary test`,
  );
}
