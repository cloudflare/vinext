// A "use client" component that tsc compiled to CommonJS ("use strict" first,
// `exports.X = X`, next/script through __importDefault), nested in a package
// whose entry re-exports it, like @next/third-parties/google. The package also
// has a CommonJS client module that ships raw JSX, and one that requires a
// package with separate `import` and `require` conditions, in JavaScript and
// in TypeScript, one whose raw JSX uses a JSX runtime with both conditions,
// and two that only re-export another through `Object.defineProperty`
// getters: tsc's output, and the getter without tsc's `exports.X = void 0`,
// and one whose only CommonJS syntax is a getter over a local function.
import {
  ConditionalCjsClient,
  GetterLocalCjsClient,
  GetterReexportedCjsClient,
  PragmaJsxCjsClient,
  RawJsxCjsClient,
  ReexportedCjsClient,
  TscCjsClient,
  TypedConditionalCjsClient,
} from "tsc-cjs-use-client";

export default function Page() {
  return (
    <>
      <TscCjsClient label="ok" />
      <RawJsxCjsClient label="ok" />
      <ConditionalCjsClient />
      <TypedConditionalCjsClient />
      <PragmaJsxCjsClient />
      <ReexportedCjsClient label="ok" />
      <GetterReexportedCjsClient label="ok" />
      <GetterLocalCjsClient />
    </>
  );
}
