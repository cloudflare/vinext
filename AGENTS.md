# Agent Guidelines

Instructions for AI agents working on this codebase.

---

## Project Overview

**vinext** is a Vite plugin that reimplements the Next.js API surface, with Cloudflare Workers as the primary deployment target. The goal: take any Next.js app and deploy it to Workers with one command.

vinext reimplements the Next.js API surface using Vite, with Cloudflare Workers as the primary deployment target. The goal is to let developers keep their existing Next.js code and deploy it to Workers.

---

## Quick Reference

### Commands

```bash
pnpm test                                        # Vitest — full suite (~2 min, serial)
pnpm test tests/routing.test.ts                  # Run a single test file (~seconds)
pnpm test tests/shims.test.ts tests/link.test.ts # Run specific files
pnpm run test:e2e                                # Playwright E2E tests (all projects, use PLAYWRIGHT_PROJECT=<name> to target one)
pnpm run check                                   # Format, lint, and type checks
pnpm run lint                                    # Lint only (type-aware oxlint)
pnpm run fmt                                     # oxfmt (format)
pnpm run fmt:check                               # oxfmt (check only, no writes)
pnpm run build                                   # Build the vinext package (via vp pack)
```

### Project Structure

```
packages/vinext/src/
  index.ts              # Main Vite plugin
  cli.ts                # vinext CLI
  shims/                # One file per next/* module
  routing/              # File-system route scanners
  server/               # SSR handlers, ISR, middleware
  cloudflare/           # KV cache handler

tests/
  *.test.ts             # Vitest tests
  fixtures/             # Test apps (pages-basic, app-basic, etc.)
  e2e/                  # Playwright tests

examples/               # User-facing demo apps
```

### Key Files

| File                       | Purpose                                                            |
| -------------------------- | ------------------------------------------------------------------ |
| `index.ts`                 | Vite plugin — resolves `next/*` imports, generates virtual modules |
| `shims/*.ts`               | Reimplementations of `next/link`, `next/navigation`, etc.          |
| `server/dev-server.ts`     | Pages Router SSR handler                                           |
| `entries/app-rsc-entry.ts` | App Router RSC entry generator                                     |
| `routing/pages-router.ts`  | Scans `pages/` directory                                           |
| `routing/app-router.ts`    | Scans `app/` directory                                             |

---

## Development Workflow

### Adding a New Feature

1. **Check if Next.js has it** — look at Next.js source to understand expected behavior
2. **Search the Next.js test suite** — before writing code, search `test/e2e/` and `test/unit/` in the Next.js repo for related test files (see below)
3. **Add tests first** — put test cases in the appropriate `tests/*.test.ts` file
4. **Implement in shims or server** — most features are either a shim (`next/*` module) or server-side logic
5. **Add fixture pages if needed** — `tests/fixtures/` has test apps for integration testing
6. **Run the relevant test file(s)** to verify your changes (see [Running Tests](#running-tests) below)

### Searching the Next.js Test Suite

**This is a required step for all feature work and bug fixes.** Before writing code, search the Next.js repo's `test/e2e/` and `test/unit/` directories for tests related to whatever you're working on. Search broadly, not just for exact feature names.

For example, when working on middleware:

- Search for `middleware` and `proxy` in test directory names
- Search for error messages like `"must export"` to find validation tests
- Check for edge cases like missing exports, misspelled names, invalid configs

**Why this matters:** vinext aims to match Next.js behavior exactly. If Next.js has a test for it, we should have an equivalent test. Missing this step has caused silent behavioral differences, like middleware failing open on invalid exports instead of throwing an error (which Next.js tests explicitly).

When you find relevant Next.js tests, port the test cases to our test suite and include a comment linking back to the original Next.js test file:

```ts
// Ported from Next.js: test/e2e/app-dir/proxy-missing-export/proxy-missing-export.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/proxy-missing-export/proxy-missing-export.test.ts
```

**Local Next.js clone for fast searching:**

Keep a local clone of the Next.js repo for fast `rg` (ripgrep) searches. This is much faster and more reliable than `gh search code` for exploratory searches.

```bash
# First time: clone into .nextjs-ref (gitignored)
git clone --depth 1 --single-branch --branch canary https://github.com/vercel/next.js.git .nextjs-ref

# Update periodically
git -C .nextjs-ref pull --ff-only
```

The `.nextjs-ref` directory is gitignored. Use it for searching source, tests, and closed PR context:

```bash
# Search test suite for how Next.js handles a behavior
rg -l "javascript:" .nextjs-ref/test/ -g "*.test.*"
rg -l "router\.push" .nextjs-ref/test/e2e/ | head -20

# Search source for implementation details
rg -n "x-middleware-override-headers" .nextjs-ref/packages/next/src/
rg -n "isExternalUrl" .nextjs-ref/packages/next/src/

# Search for how config headers/redirects are ordered relative to middleware
rg -n "headers.*redirect.*middleware" .nextjs-ref/packages/next/src/server/
```

**Use `gh search code` when the local clone is not available:**

```bash
gh search code "middleware" --repo vercel/next.js --filename "*.test.*" --limit 20
gh search code "must export" --repo vercel/next.js --filename "*.test.*" --limit 10
```

### Running Tests

**Always run targeted tests, not the full suite.** The full Vitest suite takes ~2 minutes because test files run serially (to avoid Vite deps optimizer cache races). Running the full suite during development wastes time, especially when multiple agents are working on the repo simultaneously.

**Prefer `vp` for day-to-day local work.** The `pnpm` scripts above still work, but current repo workflow and CI debugging usually use the direct Vite+ commands:

```bash
vp check tests/app-router.test.ts
vp test run tests/app-router.test.ts
vp test run tests/app-router.test.ts -t "route handler"
vp run vinext#build
```

**During development**, run only the test file(s) relevant to your change:

```bash
# Run a single test file (fast — seconds, not minutes)
pnpm test tests/routing.test.ts

# Run a few related files
pnpm test tests/shims.test.ts tests/link.test.ts

# Run all nextjs-compat tests
pnpm test tests/nextjs-compat/

# Run tests matching a name pattern
pnpm test -t "middleware"
```

**Which test files to run** depends on what you changed:

| If you changed...                              | Run these tests                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A shim (`shims/*.ts`)                          | `tests/shims.test.ts` + the specific shim test (e.g., `tests/link.test.ts`)              |
| Routing (`routing/*.ts`)                       | `tests/routing.test.ts`, `tests/route-sorting.test.ts`                                   |
| App Router server (`entries/app-rsc-entry.ts`) | `tests/app-router.test.ts`, `tests/features.test.ts`                                     |
| Pages Router server (`server/dev-server.ts`)   | `tests/pages-router.test.ts`                                                             |
| Caching/ISR                                    | `tests/isr-cache.test.ts`, `tests/fetch-cache.test.ts`, `tests/kv-cache-handler.test.ts` |
| Build/deploy                                   | `tests/deploy.test.ts`, `tests/build-optimization.test.ts`                               |
| Next.js compat features                        | `tests/nextjs-compat/` (the relevant file)                                               |

**Let CI run the full suite.** The full Vitest suite and the Playwright E2E matrix in `.github/workflows/ci.yml` run in CI on PRs. You do not need to run the full suite locally before pushing. CI will catch any cross-cutting regressions.

**When to run the full suite locally:** Only if you're making a broad change that touches shared infrastructure (e.g., the Vite plugin's `resolveId` hook, virtual module generation, or the test helpers themselves). Even then, consider pushing and letting CI do it.

### Fixing Bugs

**Always verify Next.js behavior first.** Before writing a fix, confirm how Next.js handles the same scenario. This applies to security fixes, bug reports, and behavioral changes. We have repeatedly shipped fixes that diverged from Next.js because this step was skipped. Specific things to check:

1. **Search the Next.js test suite** (in `.nextjs-ref/test/`) for tests covering the behavior. If Next.js has a test, that is the authoritative answer for what the correct behavior is.
2. **Search Next.js issues and PRs** for prior discussion. Many behaviors are intentional design choices (e.g., Next.js intentionally does not block `javascript:` URIs in `router.push()`, config headers intentionally run before middleware). Use `gh search code` or EXA web search for this.
3. **Search Next.js source** (in `.nextjs-ref/packages/next/src/`) for the implementation. Understand what they do before deciding what we should do.
4. **Document what you found.** When creating a PR or closing an issue, link to the Next.js test, issue, or docs that informed the decision.

If Next.js and vinext should behave differently (defense-in-depth, Cloudflare-specific requirements), that is OK, but it must be a deliberate, documented decision, not an accidental divergence.

**Always check dev and prod server parity.** Request handling logic exists in multiple places that must stay in sync:

- `entries/app-rsc-entry.ts` — App Router dev (generates the RSC entry)
- `server/dev-server.ts` — Pages Router dev
- `server/prod-server.ts` — Pages Router production (handles middleware, routing, SSR directly)
- `cloudflare/worker-entry.ts` — Cloudflare Workers entry

The App Router production server delegates to the built RSC entry, so it inherits fixes from `entries/app-rsc-entry.ts`. But the Pages Router production server has its own middleware/routing/SSR logic that must be updated separately.

When fixing a bug in any of these files, check whether the same bug exists in the others. Do not leave known bugs as "follow-ups" — fix them in the same PR.

### Parity Target, Scope and Accepted Deviations

These are the rules the merge judge (`.alcora/merge-judge`) applies. They are also the rules for anyone writing a fix.

- **Next.js canary is the parity target, in every area.** Check behaviour against `.nextjs-ref` (canary), not against the `next` version the workspace pins or the latest stable release. When canary and stable differ, follow canary. The pinned `next` is a build input (types, test tooling), not a behaviour reference.
- **A fix's scope** is the bug the issue reports, plus the same mistake at every other site: dev and production, the Node and Workers servers, the other adapters, and an untaken branch of the same logic. A case the issue names is in scope whatever the pull request says about it. A different bug, even a closely related one (another field, option, header or behaviour), is out of scope: list it as a follow-up and don't fix it in the same pull request. A small extra fix that came naturally with the in-scope one (in the code the fix touches, a few lines) can stay; one that grows the pull request goes in its own.
- **A parity gap left** is an in-scope case the fix leaves broken: where vinext, after the fix, still behaves differently from canary, or, for vinext's own behaviour (its build, CLI or Cloudflare adapter), still has the bug. Leaving one on purpose doesn't make it out of scope: fix it, or, for a case with a Next.js counterpart, decline it with canary evidence that it matches one of the accepted deviations below.
- **Every changed or removed test assertion must follow from the behaviour change**, shown against canary when the behaviour has a Next.js counterpart. Loosening, skipping or deleting a test to make it pass is never acceptable. A test marked "Ported from Next.js" keeps the upstream assertion unless canary changed it.

**Accepted deviations.** A gap that matches one of these, with the evidence it names, can be left:

- **Vite answers the dev request first.** In `vp dev`, Vite's own middleware (its transform middleware, its `base` handling) answers some requests before vinext sees them. Acceptable when a checked-in test shows the response is still the same kind of answer (for example a 404 that renders nothing), only not vinext's exact body. A probe described in the pull request isn't evidence: the judge can't run it.
- **Documented differences.** The maintainers signed off on a gap that `docs/` (for example `docs/reference/differences.mdx`) already documented on the default branch before the pull request. The evidence is the doc's path and the passage. A pull request can't add its own gap to the docs to make it acceptable.
- **Edge cases vinext can't read reliably.** A static-analysis or emulation edge case (an unusual config or code shape, a parser disagreement) where vinext, after the fix, does what it did before, listed under the pull request's Known limitations. Never the case the issue names, never the same bug on another path, and never anything the change makes worse.
- **Platform limits.** A runtime vinext supports can't do what Next.js does there (for example, Workers can't send a body with a 205, a null-body status in the Fetch spec), and the change keeps one behaviour on every runtime. The evidence is the spec or the platform's docs.

### Debugging

- **Dev server logs**: Run `npx vite dev` in a fixture directory
- **RSC streaming issues**: Context is often cleared before stream consumption — check AsyncLocalStorage usage
- **Module resolution**: Vite has separate module instances for RSC/SSR/client environments

### Test Fixtures

- `tests/fixtures/pages-basic/` — Pages Router test app
- `tests/fixtures/app-basic/` — App Router test app
- `examples/app-router-cloudflare/` — App Router on Workers
- `examples/pages-router-cloudflare/` — Pages Router on Workers

Add new test pages to fixtures, not to examples. Examples are for user-facing demos.

### Examples (Ecosystem Ports)

The `examples/` directory contains real-world Next.js apps ported to run on vinext. These are deployed to Cloudflare Workers on every push to main (see `.github/workflows/deploy-examples.yml`).

| Example                   | Type                               | URL                                          |
| ------------------------- | ---------------------------------- | -------------------------------------------- |
| `app-router-cloudflare`   | App Router basics                  | `app-router-cloudflare.vinext.workers.dev`   |
| `pages-router-cloudflare` | Pages Router basics                | `pages-router-cloudflare.vinext.workers.dev` |
| `app-router-playground`   | Next.js playground (MDX, Tailwind) | `app-router-playground.vinext.workers.dev`   |
| `realworld-api-rest`      | RealWorld spec (Pages Router)      | `realworld-api-rest.vinext.workers.dev`      |
| `nextra-docs-template`    | Nextra docs site (MDX, App Router) | `nextra-docs-template.vinext.workers.dev`    |
| `apps/web/benchmarks`     | Performance benchmarks             | `vinext-web.vinext.workers.dev/benchmarks`   |
| `hackernews`              | HN clone (App Router, RSC)         | `hackernews.vinext.workers.dev`              |

#### Adding a New Example

1. Create a directory under `examples/` with a `package.json` (use `"vinext": "workspace:*"`)
2. Add a `vite.config.ts` with `vinext()` and `cloudflare()` plugins
3. Add a `wrangler.jsonc` — for simple apps use `"main": "vinext/server/fetch-handler"` (no custom worker entry needed)
4. Add the example to the deploy matrix in `.github/workflows/deploy-examples.yml`:
   - Add to `matrix.example` array (with `name`, `project`, `wrangler_config`)
   - Add to the `examples` array in the PR comment step
5. Add a smoke test entry in `scripts/smoke-test.sh` — add a line to the `CHECKS` array:
   ```
   "your-example-name  /  expected-text-in-body"
   ```
6. Run `./scripts/smoke-test.sh` locally to verify after deploying

#### Smoke Tests

`scripts/smoke-test.sh` is a lightweight post-deploy check that curls every deployed example and verifies HTTP 200 + expected content. It runs automatically in CI after the deploy job completes.

```bash
./scripts/smoke-test.sh                    # check production URLs
./scripts/smoke-test.sh --preview pr-42    # check PR preview URLs
```

When adding a new example, always add a corresponding smoke test entry. The format is:

```
"worker-name  /path  expected-text"
```

where `expected-text` is a case-insensitive string that must appear in the response body.

#### Porting Strategy

The examples in `.github/repos.json` are the ecosystem of Next.js apps we want to support. When porting one:

1. **Use App Router** unless the original app specifically requires Pages Router
2. **Keep the same content** — the goal is to prove the app works on vinext, not to rewrite it
3. **Use `@mdx-js/rollup`** for MDX support (vinext auto-detects and injects it, or you can register it manually in `vite.config.ts`)
4. **File issues** for anything that requires workarounds — missing shims, unsupported config options, etc.
5. **Don't depend on the original framework's build plugins** — e.g., Nextra's webpack plugin won't work; port the content and build a lightweight equivalent

---

## Research Tools

### Context7 MCP

Context7 provides fast access to up-to-date documentation and source code for libraries. Use it liberally when researching how to implement something or debugging behavior.

**Key library IDs for this project:**

- `/vercel/next.js` — Next.js source code and docs
- `/llmstxt/nextjs_llms_txt` — Extended Next.js documentation
- `/vitejs/vite-plugin-react` — Vite RSC plugin docs

**Example queries:**

- How Next.js implements `headers()` and `cookies()` internally
- AsyncLocalStorage patterns for request-scoped context
- RSC streaming and rendering lifecycle
- Route matching and middleware patterns

### EXA Search

Use EXA for web search when you need to find recent discussions, blog posts, GitHub issues, or documentation that isn't in Context7. Particularly useful for:

- Finding workarounds for edge cases
- Understanding how other frameworks solved similar problems
- Locating relevant GitHub issues and discussions

### Looking at Next.js Source

**When in doubt, look at how Next.js does it.** Vinext aims to replicate Next.js behavior, so their implementation is the authoritative reference.

If you're trying to understand how something works under the hood (route matching, RSC streaming, caching behavior, API semantics), the best approach is to go look at the Next.js source code and understand what they're doing, then apply it to how we do things in this project.

Use the local `.nextjs-ref` clone for fast searching. If the clone doesn't exist yet, create it:

```bash
git clone --depth 1 --single-branch --branch canary https://github.com/vercel/next.js.git .nextjs-ref
```

---

## Code Style & Dependencies

### Prefer Node.js Built-in APIs

Always use Node.js built-in modules and APIs before reaching for third-party packages or hand-rolling your own implementation. Node ships a lot of useful utilities that people forget about or don't know exist. Examples:

- `node:util` `parseEnv` for parsing `.env` file contents (not `dotenv`)
- `node:crypto` `randomUUID()` for UUIDs (not `uuid`)
- `node:fs/promises` for async file operations
- `node:test` patterns when they apply
- `URL` and `URLSearchParams` for URL manipulation (not string splitting)
- `structuredClone` for deep cloning (not `lodash.cloneDeep`)

If a Node built-in does the job, use it. Only reach for a dependency when the built-in is genuinely insufficient.

### Path Handling: `pathslash` in Source, `node:path` in Tests

One deliberate exception to the rule above: **source files under `packages/vinext/src` import `path` from [`pathslash`](https://github.com/shulaoda/pathslash), never `node:path`** (lint-enforced via `no-restricted-imports`). pathslash delegates every operation to the real `node:path` — drive letters, per-drive cwd, case-insensitive `relative` all keep native semantics — and only converts Windows output separators to `/`. That makes every `join`/`resolve`/`relative`/`dirname` result a canonical forward-slash id by construction, so ids compose safely with Vite module ids, `startsWith`/`split("/")` route logic, and generated `import` specifiers on every platform.

- Use `toSlash` (also from `pathslash`) only where an **external-origin** string enters the codebase: `process.cwd()`, `config.root`, `fileURLToPath`, `require.resolve`, `fs.realpathSync.native`, node's glob output, and bundler-reported ids (`resolveId` importers, `watchChange`). Everything downstream of a pathslash call needs no normalization.
- `toSlash` is platform-gated (a no-op on POSIX) — and that IS the contract: Windows-style paths do not occur on POSIX at runtime. Never add an unconditional `.replaceAll("\\", "/")` to source just to make a cross-platform test pass, and don't feed Windows-shaped fixtures to tests that run on every platform. Gate Windows-only scenarios with `it.runIf(process.platform === "win32")` and keep their assertions unconditional (see `tests/build-optimization.test.ts`, `tests/dev-stack-sourcemap.test.ts`). `tests/app-route-graph.test.ts`'s `vi.mock("pathslash", ...)` (win32 flavor) is the one deliberate exception, kept so POSIX CI exercises the route graph's Windows semantics.
- Do NOT write "must be forward-slash" JSDoc contracts — the import itself is the guarantee.
- Do NOT touch URL-space backslash defenses (request-pathname `replaceAll("\\", "/")` sanitizers) — those are URL hygiene, not filesystem paths.
- A few files legitimately stay on `node:path` with an inline `oxlint-disable` and a reason: `build/standalone.ts` (native-space tree copier), `utils/commonjs-loader.ts` (Node's CJS machinery is native-keyed). Follow that pattern if you find another genuine native-space need.

**Tests are the opposite:** keep building fixture **inputs** with native `node:path` (`mkdtemp`, `path.join`, `path.resolve`) so a Windows run feeds real backslash paths into the source and actually exercises the conversion. Only the **expectations** that compare against source output move to canonical form — wrap them with `toSlash(path.join(...))` (many test files define a local `canonical()` helper for this). Switching test inputs to pathslash would make Windows runs vacuous: both sides would be forward-slash by construction and a source regression that stops normalizing would pass silently.

### Repository Lint Rules (`vinext/*`)

`oxlint-plugins/vinext.ts` holds lint rules that keep known-bad patterns out of the codebase. `vite.config.ts` decides which files each one covers. When one fires, fix the code. If the pattern is genuinely needed, disable the rule on that line with `oxlint-disable-next-line` and a comment giving the reason.

- `vinext/no-shell-true` (whole repository): no `shell: true` in `child_process` options. Pass the executable and an argument array.
- `vinext/no-client-hooks-in-server-runtime` (`packages/vinext/src/server`, except the browser-only modules exempted in `vite.config.ts`: the `app-browser-*` modules and the helpers only they import): no client-only React hooks (`useState`, `useEffect`, `useRef`, `useTransition` and the like) in server runtime modules.
- `vinext/no-json-parse-assertion` (`packages/*/src`): don't assert a type on `JSON.parse` output (`JSON.parse(text) as T`, `const value: T = JSON.parse(text)`). Parse into `unknown` and narrow it with type guards (`isUnknownRecord` from `utils/record.ts`, `typeof`, `Array.isArray`).
- `vinext/no-silent-catch` (`packages/*/src`): a `catch` block that is empty, or holds only `return;`, needs a comment inside it saying why ignoring the error is safe. Otherwise handle, rethrow or log the error.

### Never Install With `--no-frozen-lockfile`

**NEVER run installs with `--no-frozen-lockfile`** (e.g. `pnpm install --no-frozen-lockfile`) on your own. Installs are frozen by default, so updating the lockfile requires this flag — which is exactly why an agent must never run it unattended. Bypassing the frozen lockfile opens the door to supply chain attacks: a frozen lockfile pins exact, vetted dependency versions and integrity hashes, and unfreezing it can pull in unreviewed or tampered packages. If you genuinely believe the lockfile needs to change, stop and ask the user to run the install with `--no-frozen-lockfile` themselves; never run it yourself.

---

## Git Workflow

- **NEVER push directly to main.** Always create a feature branch and open a PR, even for small fixes. This ensures CI runs before changes are merged and provides a review checkpoint.

- **Branch protection is enabled on main.** Required checks: Check, Vitest, Playwright E2E. Pushing directly to main bypasses these protections and can introduce regressions.

- **NEVER use `gh pr merge --admin`.** The `--admin` flag bypasses branch protection checks entirely. If merge is blocked, investigate why — don't force it through. A blocked merge usually means a required check failed or is still running.

- **NEVER create changesets manually.** Changesets are generated automatically from Conventional Commits during CI by `scripts/create-changeset.mts` (see `.github/workflows/release.yml`). Do not run `pnpm changeset` or hand-author `.changeset/*.md` files. Instead, write a well-formed Conventional Commit message (e.g. `fix(build): ...`, `feat(router): ...`) and let CI produce the changeset.

- **To retroactively reclassify an already-merged commit, commit a changeset named after its SHA: `.changeset/<sha>.md`.** Because auto-changesets are regenerated from commit subjects every push, you cannot hand-edit them to fix a mislabeled commit. A SHA-named changeset reclassifies that commit to the bump in its frontmatter, overriding the semver bump, the changelog section, and the changelog message: the frontmatter bump sets the section (`patch`→Bug Fixes, `minor`→Features, `major`→Features (breaking); an empty/package-less one drops the commit from the release entirely), and the changeset **body becomes that commit's changelog entry** (leave it empty to keep the original commit subject). The file is a real changeset, so it's consumed and deleted on the next release (no cleanup needed). See `.changeset/README.md` for the full format.

- **PR workflow:**
  1. Create a branch: `git checkout -b fix/descriptive-name`
  2. Make changes and commit
  3. Push branch: `git push -u origin fix/descriptive-name`
  4. Open PR via `gh pr create`
  5. Wait for CI to pass — all required checks (Check, Vitest, Playwright E2E) must be green
  6. Merge via `gh pr merge --squash --delete-branch`
  7. If merge is blocked, check which status check failed and fix it — do not bypass with `--admin`

- **For large refactors, prefer small stacked PRs.** When extracting logic out of generated entries or other high-risk files, do the work in reviewable slices:
  1. Move one cohesive runtime seam into a typed helper
  2. Add focused helper tests plus minimal generator assertion updates
  3. Push, fix CI, and re-request review
  4. Rebase the next stacked branch after each merge

- **Use `/bigbonk` after meaningful updates on stacked refactor PRs.** That is the normal re-review loop for this repo once a PR has been rebased or a review comment has been addressed.

### CI for External Contributors

CI is split into safe checks (no secrets) and deploy previews (requires secrets). This lets external contributors get feedback on their PRs without exposing credentials.

**Safe CI (`ci.yml`)** runs for all PRs after first-time contributor approval:

- Check, Vitest, Playwright E2E
- Uses zero secrets and read-only permissions
- First-time contributors need one manual approval, then subsequent PRs run automatically

**Deploy previews (`deploy-examples.yml`)** run automatically only for same-repo branches:

- The entire workflow is skipped for fork PRs via a job-level `if` condition
- Cloudflare employees should push branches to the main repo (not fork), so previews deploy automatically
- For fork PRs, a maintainer can comment `/deploy-preview` to trigger the deploy (see `deploy-preview-command.yml`)

**`/deploy-preview` slash command** (`deploy-preview-command.yml`):

- Triggered by commenting `/deploy-preview` on any PR
- Restricted to org members, collaborators, and repo owners via `author_association`
- Builds all examples, deploys previews, runs smoke tests, and posts preview URLs

When modifying CI workflows, keep these rules in mind:

- `ci.yml` must never use secrets. It runs untrusted code from forks.
- `deploy-examples.yml` must skip entirely for fork PRs. Don't remove the job-level `if` guard.
- The `/deploy-preview` slash command gates secret usage behind the `author_association` check.

---

## Architecture & Gotchas

Non-obvious patterns and pitfalls discovered during development. Read this before making significant changes.

### RSC and SSR Are Separate Vite Environments

This is the single most important architectural detail. The RSC environment and the SSR environment are **separate Vite module graphs with separate module instances**. If you set state in a module in the RSC environment (e.g., `setNavigationContext()` in `next/navigation`), the SSR environment's copy of that module is unaffected.

Per-request state (pathname, searchParams, params, headers, cookies) must be **explicitly passed** from the RSC entry to the SSR entry via the `handleSsr(rscStream, navContext)` call. The SSR entry calls the setter before rendering and cleans up afterward.

**Rule of thumb:** Any per-request state that `"use client"` components need during SSR must be passed across the environment boundary. They don't share module state.

### What `@vitejs/plugin-rsc` Does vs What vinext Does

The RSC plugin handles:

- Bundler transforms for `"use client"` / `"use server"` directives
- RSC stream serialization (wraps `react-server-dom-webpack`)
- Multi-environment builds (RSC/SSR/Client)
- CSS code-splitting and auto-injection
- HMR for server components
- Bootstrap script injection for client hydration

vinext handles everything else:

- File-system routing (scanning `app/` and `pages/` directories)
- Request lifecycle (middleware, headers, redirects, rewrites, then route handling)
- Layout nesting and React tree construction
- Client-side navigation and prefetching
- Caching (ISR, `"use cache"`, fetch cache)
- All `next/*` module shims

The RSC entry's `default` export is the request handler. The plugin calls it for every request; vinext does route matching, builds the React tree, renders to RSC stream, and delegates to the SSR entry for HTML.

### Generated Entry Modules Should Stay Thin

The generated entry files under `packages/vinext/src/entries/*` are one of the easiest places for the codebase to become hard to maintain. Treat them as **codegen glue**, not as the home for large runtime subsystems.

**Rule of thumb:** generated code may describe route-specific imports, manifests, and thin closures, but it should not own substantial request lifecycle logic.

Move real behavior into normal typed modules under `packages/vinext/src/server/*` whenever the code involves:

- request/response orchestration
- streaming or teeing streams
- ISR/cache policy or cache writes
- route-handler method dispatch
- redirect / not-found / access-fallback handling
- response shaping, header merging, or middleware merge behavior
- logic that needs direct unit tests

**Preferred layering:**

1. `entries/*` — generate route-specific imports, manifests, and thin wiring
2. `server/*` — implement runtime behavior in importable typed modules
3. `tests/*` — unit test the runtime helpers directly; keep generated-entry tests focused on delegation and wiring

**Testing guidance for entry refactors:**

- If you move behavior out of a template string, add a focused unit test for the new helper module
- Update `tests/entry-templates.test.ts` or other generated-code assertions to check the new helper delegation, not the old inline implementation detail
- Prefer verifying stream/cache/error behavior in helper tests instead of asserting on giant generated strings

**App Router examples:** the long-term pattern is for files like `entries/app-rsc-entry.ts`, `entries/app-browser-entry.ts`, and `entries/app-ssr-entry.ts` to stay thin and delegate to `server/app-*.ts` helpers.

### Production Builds Require `createBuilder`

You **must** use `createBuilder()` + `builder.buildApp()` for production builds, not `build()` directly. Calling `build()` from the Vite JS API doesn't trigger the RSC plugin's multi-environment build pipeline. `buildApp()` runs the 5-step RSC/SSR/client build sequence in the correct order.

### Vite 8 Defaults

This repo currently resolves `vite` to `@voidzero-dev/vite-plus-core`, which bundles Vite 8. Keep that in mind when touching Vite config or plugin integration code:

- Prefer `oxc` over `esbuild` for new JavaScript transform config
- Prefer `optimizeDeps.rolldownOptions` over `optimizeDeps.esbuildOptions`
- Prefer `build.rolldownOptions` / `worker.rolldownOptions` over adding new `*.rollupOptions` config
- When touching existing `build.rollupOptions` or `manualChunks`, treat them as migration targets to Rolldown equivalents, not patterns to copy forward
- If something breaks only on Vite 8, check the newer `build.target` baseline and stricter CommonJS default import behavior first

### Performance Best Practices

- **Keep the common request path lightweight.** Do not statically import feature-specific runtimes from shared App Router handlers. Gate first on cheap request or route metadata, then dynamically import metadata-file, prerender-endpoint, cache-only, action, or route-handler code only when that feature is actually used. Use `import type` when only types are needed.
- **Split state from heavy implementations.** Request-scoped state, handler registration, and small public facades should live in lightweight modules so importing a setter or context helper does not pull the full cache, navigation, or rendering runtime into every environment.
- **Filter Vite hooks before JavaScript runs.** Add native hook `filter` patterns to `resolveId`, `load`, and `transform` hooks, and skip defensive early returns inside the handler in favor of the filter. Avoid broad compatibility transforms over `node_modules`, generated runtimes, prebundles, and modules that cannot contain the syntax being rewritten.
- **Prefer lazily loaded chunks.** Keep code that is only needed for specific request types behind dynamic imports so it stays off startup and common request paths. Do not eagerly merge lazy RSC chunks into shared chunks merely to reduce chunk count.
- **App Router client references are grouped by route in production.** `vinext:rsc-client-reference-loaders` (with `build/client-reference-groups.ts`) loads the `"use client"` modules that the same set of routes reaches through one group chunk, like Next.js' per-route client entries. A reference stays in its own lazy chunk when its estimated cost is over 100 KiB, or when route code reaches it through a dynamic import (`next/dynamic`, `React.lazy`). As in Next.js, each client reference's Flight row names the chunks it loads (its module chunk, the chunks that module imports, and its stylesheets; see `utils/client-reference-chunks.ts`), and `shims/internal/client-reference-loader.ts` loads them through `__webpack_chunk_load__`, so the browser entry names no client reference chunk. References in chunks every page loads (vinext's own client components) register with the browser entry instead, and their rows name no chunks. Grouping is off in dev, when the client build has any chunk group other than vinext's own (`codeSplitting.groups`, `advancedChunks`, `manualChunks`), and with `disableNextLikeChunking: true`. Keep the cost estimate cheap: it must not add per-module resolution or I/O that would regress build time.
- **Avoid repeated hot-path work.** Reuse already-computed cache keys and request derivations, hoist immutable regular expressions and lookup tables to module scope, and move deterministic parsing or asset selection to build time when possible. Do not add caching until ownership and invalidation are explicit.

Performance changes must preserve dev/production parity and all supported runtimes. A smaller dev module graph is not a win if it causes stale source-checkout code, changes RSC conditions, or breaks Cloudflare/Nitro bundling.

### Virtual Module Resolution Quirks

- **Build-time root prefix:** Vite prefixes virtual module IDs with the project root path when resolving SSR build entries. The `resolveId` hook must handle both `virtual:vinext-server-entry` and `<root>/virtual:vinext-server-entry`.
- **`\0` prefix in client environment:** When the RSC plugin generates its browser entry, it imports virtual modules using the already-resolved `\0`-prefixed ID. Vite's `import-analysis` plugin can't resolve this. Fix: strip the `\0` prefix before matching in `resolveId`.
- **Absolute paths required:** Virtual modules have no real file location, so all imports within them must use absolute paths.

### Next.js 15+ Thenable Params

Next.js 15 changed `params` and `searchParams` to Promises. For backward compatibility with pre-15 code, vinext creates "thenable objects":

```js
Object.assign(Promise.resolve(params), params);
```

This works both as `await params` (new style) and `params.id` (old style). The same pattern applies to `generateMetadata` and `generateViewport`.

### ISR Architecture

The ISR cache layer sits **above** `CacheHandler`, not inside it. `CacheHandler` (matching Next.js 16's interface) is a simple key-value store. ISR semantics live in a separate `isr-cache.ts` module:

- **Stale-while-revalidate:** Returns stale entries (not null) while background regeneration runs
- **Dedup:** A `Map<string, Promise>` keyed by cache key ensures only one regeneration per key at a time
- **Revalidate tracking:** A side map stores revalidate durations by cache key (populated on MISS, read on HIT/STALE)
- **Tag invalidation:** Tag-invalidated entries are hard-deleted (return null), unlike time-expired entries which return stale

The caching layer is pluggable. The default data cache handler is the in-memory `MemoryCacheHandler` in **all** runtimes (including Cloudflare Workers) when nothing is configured — KV is opt-in, not the default. Configure a backend declaratively via the `cache` option on the `vinext()` plugin (e.g. `cache: { data: kvDataAdapter({ binding: "VINEXT_KV_CACHE" }) }` from `@vinext/cloudflare/cache/kv-data-adapter`); the generated `virtual:vinext-cache-adapters` module registers it on the first request. The imperative `setDataCacheHandler()` / `setCdnCacheAdapter()` setters still work but are deprecated for consumers. The ISR logic works automatically with any backend.

### Next.js Request Execution Order

This is critical to get right. Many security reports and bug fixes depend on understanding which steps run before vs after middleware. The Next.js documented execution order is (source: [Next.js middleware docs](https://nextjs.org/docs/app/building-your-application/routing/middleware#matching-paths), [rewrites docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/rewrites)):

1. `headers` from next.config.js (has/missing conditions use the **original** request)
2. `redirects` from next.config.js (has/missing conditions use the **original** request)
3. **Middleware** (rewrites, redirects, header modifications, etc.)
4. `beforeFiles` rewrites from next.config.js (has/missing conditions use **post-middleware** request)
5. Filesystem routes (`public/`, `_next/static/`, pages, app)
6. `afterFiles` rewrites from next.config.js (has/missing conditions use **post-middleware** request)
7. Dynamic routes (`/blog/[slug]`)
8. `fallback` rewrites from next.config.js

**Key implications:**

- Config headers and redirects run BEFORE middleware. Their `has`/`missing` conditions evaluate against the original incoming request, not middleware-modified state. If you need middleware-aware conditional headers, set them in middleware itself.
- `_next/static/*` (build output) is served directly without middleware. But `public/` directory files go through middleware.
- `beforeFiles`, `afterFiles`, and `fallback` rewrites run AFTER middleware and should see middleware-modified request state.

**Current vinext gap:** vinext evaluates config headers at step 6 (after middleware) instead of step 1 (before middleware). The has/missing conditions correctly use the pre-middleware request context, but the timing of when headers are applied differs from Next.js. This is a known parity gap tracked for future work.

### Ecosystem Library Compatibility

When adding support for third-party Next.js libraries:

- **`next/navigation.js` (with .js extension):** Libraries like `nuqs` import with the `.js` extension. Vite's `resolve.alias` does exact matching, so a `resolveId` hook strips `.js` from `next/*` imports and redirects through the shim map.
- **Shims and the dep optimizer:** An installed vinext lives in `node_modules`, so Vite would pre-bundle `next/*` and `vinext/*` specifiers into a second copy of the shim and its module state (router state, instrumentation hooks). The App Router runtime loads raw, so App Router clients and every server optimizer exclude every shim specifier (`shimOptimizeDepsExclude`) and drop them from `optimizeDeps.include`. The dependency scan does not crawl excluded shims, so a client shim's third-party import must be listed in `CLIENT_OPTIONAL_OPTIMIZE_DEPS_INCLUDE` or the first request that renders it re-optimizes and reloads. The Pages Router client entry imports `next/router` through the optimizer, so Pages-only clients keep pre-bundling the shims with their runtime (one copy, far fewer requests); state shared with the few raw runtime modules must live on `globalThis` (see `instrumentation-client-state.ts`). In dev, Vite adds `?v=<browserHash>` to files in `node_modules` and to relative imports from them, so shim paths that vinext's `resolveId` returns go through `this.resolve` too. A bare absolute path would load a second, unversioned instance next to the runtime's. This repo's workspace symlink hides the duplicate-state bug, so `tests/dep-scan-bundled-deps.test.ts` guards both layouts.
- **next-themes:** Works out of the box. ThemeProvider, `useTheme`, SSR script injection all function correctly.
- **next-intl:** Works with `createNextIntlPlugin`, or without it when the request config is at `(src/)i18n/request.*`. vinext picks up the plugin's `next-intl/config` alias (including a custom `requestConfig` path) from its webpack/Turbopack config, or auto-detects that default location when the plugin is absent. vinext also runs the plugin's catalog loader on its experimental `messages` catalogs (including `precompile`), but not its `extract` loader. `tests/fixtures/cf-next-intl` ports next-intl's App Router playground and `tests/fixtures/cf-next-intl-example` its canonical App Router example (static rendering); both run their Playwright suites against a Workers build.
- **General pattern:** Libraries that only import from `next/*` public APIs tend to work. Libraries that depend on Next.js build plugins or internal APIs need custom shimming.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs from `vite-plus/test`, for example `import { describe, expect, it } from 'vite-plus/test'`, not from `vitest`. A single `vite-plus` install provides them.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
