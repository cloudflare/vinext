/**
 * Oxlint plugin: vinext.
 *
 * Repository rules that keep contributors (people and agents) away from
 * patterns that have caused bugs or security problems in vinext. Each rule
 * lives in its own module under `./vinext/` with its rationale; vite.config.ts
 * decides which files each rule applies to.
 */
import { definePlugin } from "vite-plus/lint/plugins";

import { noClientHooksInServerRuntime } from "./vinext/no-client-hooks-in-server-runtime.ts";
import { noJsonParseAssertion } from "./vinext/no-json-parse-assertion.ts";
import { noShellTrue } from "./vinext/no-shell-true.ts";
import { noSilentCatch } from "./vinext/no-silent-catch.ts";

export default definePlugin({
  meta: { name: "vinext" },
  rules: {
    "no-client-hooks-in-server-runtime": noClientHooksInServerRuntime,
    "no-json-parse-assertion": noJsonParseAssertion,
    "no-shell-true": noShellTrue,
    "no-silent-catch": noSilentCatch,
  },
});
