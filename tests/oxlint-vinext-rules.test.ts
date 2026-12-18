/**
 * Tests for the repository lint rules in oxlint-plugins/vinext/. Each rule
 * runs on in-memory sources through Oxlint's RuleTester; vite.config.ts
 * decides which files each rule applies to.
 */
import { describe, it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { noShellTrue } from "../oxlint-plugins/vinext/no-shell-true.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { sourceType: "module", parserOptions: { lang: "ts" } },
});

ruleTester.run("vinext/no-shell-true", noShellTrue, {
  valid: [
    'spawn("git", ["status"], { cwd });',
    'spawn("git", ["status"], { shell: false });',
    "spawn(cmd, { shell: useShell });",
    'const config = { "shell-true": true, shellMode: true };',
    // A computed key isn't the `shell` option name.
    "const options = { [shell]: true };",
  ],
  invalid: [
    {
      code: "spawn(cmd, { cwd, shell: true });",
      errors: [{ message: /Do not run commands through a shell/, line: 1, column: 18 }],
    },
    {
      code: 'execSync(cmd, { "shell": true });',
      errors: 1,
    },
    {
      code: "const options = { stdio: 'inherit', shell: true };\nspawnSync(cmd, options);",
      errors: 1,
    },
  ],
});
