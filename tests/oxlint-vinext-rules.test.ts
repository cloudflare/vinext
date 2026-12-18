/**
 * Tests for the repository lint rules in oxlint-plugins/vinext/. Each rule
 * runs on in-memory sources through Oxlint's RuleTester; vite.config.ts
 * decides which files each rule applies to.
 */
import { describe, it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { noClientHooksInServerRuntime } from "../oxlint-plugins/vinext/no-client-hooks-in-server-runtime.ts";
import { noJsonParseAssertion } from "../oxlint-plugins/vinext/no-json-parse-assertion.ts";
import { noShellTrue } from "../oxlint-plugins/vinext/no-shell-true.ts";
import { noSilentCatch } from "../oxlint-plugins/vinext/no-silent-catch.ts";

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
    "spawn(cmd, { shell: false as boolean });",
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
    // TypeScript wrappers and parentheses leave the runtime value `true`.
    { code: "spawn(cmd, { shell: true as const });", errors: 1 },
    { code: "spawn(cmd, { shell: true satisfies boolean });", errors: 1 },
    { code: "spawn(cmd, { shell: <true>true });", errors: 1 },
    { code: "spawn(cmd, { shell: (true as const)! });", errors: 1 },
    { code: "spawn(cmd, { shell: (true) });", errors: 1 },
  ],
});

ruleTester.run("vinext/no-silent-catch", noSilentCatch, {
  valid: [
    "try { run(); } catch (error) { console.warn(error); }",
    "try { run(); } catch (error) { throw new Error('failed', { cause: error }); }",
    "function read() { try { return load(); } catch { return null; } }",
    "try { run(); } catch {\n  // The file is optional; a missing file means no overrides.\n}",
    "try { run(); } catch { /* best effort: the socket may already be closed */ }",
    "function stop() { try { run(); } catch {\n  // Already stopped.\n  return;\n} }",
    "let failed = false;\ntry { run(); } catch { failed = true; }",
  ],
  invalid: [
    {
      code: "try { run(); } catch {}",
      errors: [{ message: /silently swallows the error/, line: 1, column: 15 }],
    },
    {
      code: "try { run(); } catch (error) {\n}",
      errors: 1,
    },
    {
      code: "function stop() { try { run(); } catch { return; } }",
      errors: 1,
    },
    {
      // A comment outside the block doesn't explain the catch.
      code: "// best effort\ntry { run(); } catch {}",
      errors: 1,
    },
    {
      code: "try { run(); } catch (outer) { try { cleanup(); } catch {} throw outer; }",
      errors: 1,
    },
    // Empty statements don't handle the error.
    { code: "try { run(); } catch { ; }", errors: 1 },
    { code: "function stop() { try { run(); } catch { ; return; } }", errors: 1 },
  ],
});

ruleTester.run("vinext/no-client-hooks-in-server-runtime", noClientHooksInServerRuntime, {
  valid: [
    'import { cache, use, useId, useMemo, createElement } from "react";',
    'import { useContext } from "react";',
    'import type { useState } from "react";',
    'import { type useRef } from "react";',
    'import { useState } from "./local-state.js";',
    'import React from "react";\nconst element = React.createElement("div");',
    // The rule only looks at bindings from react and react-dom.
    "const store = { useState() {} };\nstore.useState();",
    'import * as React from "react";\nconst key = "useState";\nReact[key];',
    {
      code: '"use client";\nimport { useEffect, useState } from "react";',
    },
    {
      code: '"use strict";\n"use client";\nimport { useState } from "react";',
    },
  ],
  invalid: [
    {
      code: 'import { useState } from "react";',
      errors: [{ message: /`useState` is a client-only React hook/, line: 1, column: 9 }],
    },
    {
      code: 'import { useEffect, useMemo, useRef as useLocalRef } from "react";',
      errors: [{ message: /`useEffect`/ }, { message: /`useRef`/ }],
    },
    {
      code: 'import { useFormStatus } from "react-dom";',
      errors: [{ message: /`useFormStatus`/ }],
    },
    {
      code: 'import React from "react";\nexport function f() { return React.useLayoutEffect; }',
      errors: [{ message: /`useLayoutEffect`/, line: 2 }],
    },
    {
      code: 'import * as R from "react";\nR.useSyncExternalStore(subscribe, read);',
      errors: [{ message: /`useSyncExternalStore`/ }],
    },
    {
      // A directive after other statements is not a directive.
      code: 'import { useState } from "react";\n"use client";',
      errors: 1,
    },
  ],
});

ruleTester.run("vinext/no-json-parse-assertion", noJsonParseAssertion, {
  valid: [
    "const value: unknown = JSON.parse(text);",
    "const value = JSON.parse(text) as unknown;",
    "const value = <unknown>JSON.parse(text);",
    "const value = JSON.parse(text);",
    "const data = parse(text) as Data;",
    "const data = YAML.parse(text) as Data;",
    "const data = JSON.stringify(value) as string;",
    // Only direct uses of the JSON.parse result are reported.
    "const params = fromJson(JSON.parse(text)) as Params;",
    "const { version }: { version?: string } = readPackage();",
  ],
  invalid: [
    {
      code: "const pkg = JSON.parse(text) as { version?: string };",
      errors: [{ message: /Don't assert a type on JSON.parse output/, line: 1, column: 12 }],
    },
    {
      code: "const pkg = <PackageJson>JSON.parse(text);",
      errors: 1,
    },
    {
      code: "const pkg = (JSON.parse(text)) as PackageJson;",
      errors: 1,
    },
    {
      code: "const pkg = JSON.parse(text) as unknown as PackageJson;",
      errors: 1,
    },
    {
      code: "const pkg = JSON.parse(text)! as PackageJson;",
      errors: 1,
    },
    {
      code: "const version = (JSON.parse(text) as { version: string }).version;",
      errors: 1,
    },
    {
      code: "const pkg: PackageJson = JSON.parse(text);",
      errors: [{ message: /Don't assert a type on JSON.parse output/, line: 1, column: 6 }],
    },
    {
      code: "const pkg: PackageJson = JSON.parse(text) as unknown;",
      errors: 1,
    },
    {
      // Reported once, on the assertion, not again on the annotation.
      code: "const pkg: PackageJson = JSON.parse(text) as PackageJson;",
      errors: 1,
    },
  ],
});
