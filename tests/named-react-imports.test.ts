/**
 * The App Router client runtime should import React by name so production
 * bundles can tree-shake unused APIs. Default and namespace imports keep the
 * whole React object live.
 *
 * Modules also evaluated under the `react-server` condition keep a
 * namespace/default import on purpose: that condition does not export
 * `createContext` or hooks, so a named import would fail at link time instead
 * of being `undefined` for the existing runtime guards:
 *   shims/navigation.ts
 *   shims/internal/app-router-context.ts
 *   shims/navigation-context-state.ts
 *   shims/app-router-tree-context.ts
 *   shims/caught-not-found-boundaries.ts
 *   shims/script-nonce-context.tsx
 *   shims/error-boundary-navigation.ts
 *
 * Also preserved:
 *   client/react-instance-bootstrap.ts — registers the whole React instance
 *   client/dev-console-error.ts — optional APIs via namespace
 *   shims/internal/navigation-transition-types.ts — optional `addTransitionType` via cast
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SRC = path.resolve(import.meta.dirname, "../packages/vinext/src");

const MODULES = [
  "shims/app-router-navigation.ts",
  "shims/app-router-scroll.tsx",
  "shims/slot.tsx",
  "shims/error-boundary.tsx",
  "shims/before-interactive-context.tsx",
  "shims/default-forbidden.tsx",
  "shims/default-not-found.tsx",
  "shims/default-unauthorized.tsx",
  "shims/http-access-error-fallback.tsx",
  "shims/default-global-error.tsx",
  "server/app-browser-entry.ts",
  "server/app-browser-navigation-controller.ts",
];

const DEFAULT_OR_NS =
  /^\s*import\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)(?:\s*,\s*\{[\s\S]*?\})?\s+from\s+["']react(?:-dom(?:\/client)?)?["']/m;

describe("named React imports in the App Router client runtime", () => {
  for (const rel of MODULES) {
    it(`${rel} has no default or namespace React import`, () => {
      const source = fs.readFileSync(path.join(SRC, rel), "utf8");
      expect(source).not.toMatch(DEFAULT_OR_NS);
    });
  }
});
