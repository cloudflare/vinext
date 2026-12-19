/**
 * Tests for the repository lint rules in oxlint-plugins/vinext/. Each rule
 * runs on in-memory sources through Oxlint's RuleTester; vite.config.ts
 * decides which files each rule applies to.
 */
import fs from "node:fs";
import path from "node:path";
import { toSlash } from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { noClientHooksInServerRuntime } from "../oxlint-plugins/vinext/no-client-hooks-in-server-runtime.ts";
import { noJsonParseAssertion } from "../oxlint-plugins/vinext/no-json-parse-assertion.ts";
import viteConfig from "../vite.config.ts";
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
    'import { type default as React } from "react";\ntype S = typeof React.useState;',
    'import { useState } from "./local-state.js";',
    'import React from "react";\nconst element = React.createElement("div");',
    // The rule only looks at bindings from react and react-dom.
    "const store = { useState() {} };\nstore.useState();",
    'import * as React from "react";\nconst key = "useState";\nReact[key];',
    // A local binding that shadows the import isn't React.
    'import React from "react";\nfunction f(React: Store) { React.useState(); }',
    'import * as R from "react";\nfunction f() { const R = store; R.useRef(); }',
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
      // A default import written as a named specifier.
      code: 'import { default as React } from "react";\nReact.useState(0);',
      errors: [{ message: /`useState`/, line: 2 }],
    },
    {
      // Nested scopes that don't shadow the import still resolve to it.
      code: 'import React from "react";\nfunction f(store: Store) { return () => React.useState(store); }',
      errors: [{ message: /`useState`/ }],
    },
    {
      // A type-only declaration doesn't shadow the value import.
      code: 'import React from "react";\nfunction f() { interface React {} React.useState(); }',
      errors: [{ message: /`useState`/ }],
    },
    {
      code: 'import * as R from "react";\nfunction f() { type R = string; R.useRef(); }',
      errors: [{ message: /`useRef`/ }],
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
    "const { version }: unknown = JSON.parse(text);",
    // A local binding named JSON isn't the global JSON.
    "function parse(JSON: Parser) { return JSON.parse(text) as Data; }",
    'import { JSON } from "./json.js";\nconst data: Data = JSON.parse(text);',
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
    {
      // Also once when the assertion is wrapped in parentheses and `!`.
      code: "const pkg: PackageJson = (JSON.parse(text) as PackageJson)!;",
      errors: 1,
    },
    {
      code: "const { version }: PackageJson = JSON.parse(text);",
      errors: 1,
    },
    {
      code: "const [first]: string[] = JSON.parse(text);",
      errors: 1,
    },
    {
      // A parameter named JSON elsewhere doesn't hide the global.
      code: "function parse(JSON: Parser) {}\nconst data: Data = JSON.parse(text);",
      errors: [{ message: /Don't assert a type on JSON.parse output/, line: 2 }],
    },
  ],
});

describe("vinext/no-client-hooks-in-server-runtime file globs in vite.config.ts", () => {
  const RULE = "vinext/no-client-hooks-in-server-runtime";
  const REPO_ROOT = path.resolve(import.meta.dirname, "..");
  const SRC = "packages/vinext/src";
  const SERVER = `${SRC}/server`;

  type Override = { files: string[]; rules?: Record<string, unknown> };
  const overrides = (viteConfig as { lint: { overrides: Override[] } }).lint.overrides;

  // Later overrides win, as in Oxlint.
  function ruleSetting(file: string): unknown {
    let setting: unknown = undefined;
    for (const override of overrides) {
      if (!override.rules || !(RULE in override.rules)) continue;
      if (override.files.some((glob) => path.matchesGlob(file, glob))) {
        setting = override.rules[RULE];
      }
    }
    return setting;
  }

  function sourceFiles(dir: string): string[] {
    return fs
      .readdirSync(path.join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => `${dir}/${toSlash(file)}`);
  }

  const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
  const isBrowserEntryModule = (file: string) =>
    /^app-browser-.*\.tsx?$/.test(path.posix.basename(file));

  // server/ modules that the app-browser-* modules import and that nothing
  // else in the package source mentions by path.
  function browserOnlyServerModules(): string[] {
    const sources = sourceFiles(SRC);
    const browserEntries = sources.filter(
      (file) => file.startsWith(`${SERVER}/`) && isBrowserEntryModule(file),
    );
    const candidates = new Set<string>();
    for (const entry of browserEntries) {
      for (const match of read(entry).matchAll(/from "\.\/([^"]+)\.js"/g)) {
        const name = match[1];
        if (!isBrowserEntryModule(`${name}.ts`)) candidates.add(name);
      }
    }
    const others = sources
      .filter((file) => !browserEntries.includes(file))
      .map((file) => ({ file, code: read(file) }));
    return [...candidates]
      .filter((name) =>
        others.every(
          ({ file, code }) =>
            file === `${SERVER}/${name}.ts` || !new RegExp(`/${name}(\\.js)?["']`).test(code),
        ),
      )
      .map((name) => `${SERVER}/${name}.ts`)
      .sort();
  }

  it("applies to server runtime modules", () => {
    expect(ruleSetting(`${SERVER}/app-rsc-handler.ts`)).toBe("error");
    expect(ruleSetting(`${SERVER}/app-page-route-wiring.tsx`)).toBe("error");
    expect(ruleSetting(`${SRC}/shims/link.tsx`)).toBeUndefined();
  });

  it("exempts exactly the browser-only modules in server/", () => {
    const exempt = sourceFiles(SERVER)
      .filter((file) => !isBrowserEntryModule(file) && ruleSetting(file) === "off")
      .sort();
    const browserOnly = browserOnlyServerModules();
    expect(browserOnly).toContain(`${SERVER}/app-inline-css-client.ts`);
    expect(exempt).toEqual(browserOnly);
    for (const file of sourceFiles(SERVER).filter(isBrowserEntryModule)) {
      expect(ruleSetting(file)).toBe("off");
    }
  });
});
