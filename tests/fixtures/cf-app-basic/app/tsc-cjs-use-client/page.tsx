// A "use client" component that tsc compiled to CommonJS ("use strict" first,
// `exports.X = X`, next/script through __importDefault), nested in a package
// whose entry re-exports it, like @next/third-parties/google. The package also
// has a CommonJS client module that ships raw JSX, and one that requires a
// package with separate `import` and `require` conditions, in JavaScript and
// in TypeScript.
import {
  ConditionalCjsClient,
  RawJsxCjsClient,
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
    </>
  );
}
