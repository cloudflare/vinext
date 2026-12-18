// A "use client" component that tsc compiled to CommonJS, nested in a React
// library whose entry re-exports it, like @next/third-parties/google.
import { TscCjsClient } from "tsc-cjs-use-client";

export default function Page() {
  return <TscCjsClient label="ok" />;
}
