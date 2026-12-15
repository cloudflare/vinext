Barrel packages for `tests/optimize-imports-node-cjs.test.ts` and
`tests/optimize-imports-ts-barrel.test.ts`.

- `node-cjs-icons` is laid out like lucide-react 1.x: `exports["."]` lists
  `module` before a `node` condition that points at a CommonJS build, so the
  ESM barrel wins in key order. Its top-level `main` is the CommonJS build
  and it has no top-level `module`, so the ESM barrel is reached only through
  `exports["."]`.
- `node-first-icons` lists `node` (CommonJS) before `import`/`module`, so the
  CommonJS build wins in key order, as it does in Next.js. Its top-level
  `module` is the ESM barrel, so the CommonJS build is reached only through
  `exports["."]`.

`node-cjs-icons`' ESM build also copies lucide-react's client modules:
`Icon.mjs` and `context.mjs` start with `"use strict"; "use client";`, every
icon renders `Icon`, and `Icon` reads `LucideProvider`'s context. The `app/`
directory renders a provider around an icon from a Server Component and from
a Client Component, so a rewrite that loads a second copy of `context.mjs`
loses the provider's color.

`packages/ts-barrel-shapes` is a workspace package that exports its
TypeScript source: its barrel `src/index.ts` has `export type`, an inline
`type` specifier and an `export *` into a `.ts` file with type annotations.
It also has a NodeNext-style `export * from "./scale.js"` whose target is
`scale.ts`, and an `export *` into `tokens.ts`, whose `export import` aliases
take precedence over the same names from its own `export *`. It lives outside `node_modules`, as a workspace package does once
its link is resolved, so dev watches its files; the test links it into a
temporary app's `node_modules`, next to a link to `node-cjs-icons` for
barrels that share a sub-package source.
