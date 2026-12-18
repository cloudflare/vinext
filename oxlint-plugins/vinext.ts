/**
 * Oxlint plugin: vinext.
 *
 * Repository rules that keep contributors (people and agents) away from
 * patterns that have caused bugs or security problems in vinext. Each rule
 * lives in its own module under `./vinext/` with its rationale; vite.config.ts
 * decides which files each rule applies to.
 */
import { definePlugin } from "vite-plus/lint/plugins";

import { noShellTrue } from "./vinext/no-shell-true.ts";

export default definePlugin({
  meta: { name: "vinext" },
  rules: {
    "no-shell-true": noShellTrue,
  },
});
