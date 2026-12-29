// A "use client" component that tsc compiled to CommonJS, nested in a React
// library whose entry re-exports it, like @next/third-parties/google, a
// CommonJS client module from the same library shipped as TypeScript with a
// type-only import, and one that re-exports a component through an
// `Object.defineProperty` getter alone.
import { GetterReexportedCjsClient, TscCjsClient, TypedCjsClient } from "tsc-cjs-use-client";

export default function Page() {
  return (
    <>
      <TscCjsClient label="ok" />
      <TypedCjsClient />
      <GetterReexportedCjsClient />
    </>
  );
}
