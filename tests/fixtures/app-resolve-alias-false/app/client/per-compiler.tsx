"use client";

// next.config.mjs's webpack hook aliases 'per-compiler-lib/client' to `false`
// for the client compiler only, and 'per-compiler-lib/server' for the server
// compiler only. vinext ignores a `false` alias set for one compiler only, so
// both load the real module, in SSR and in the browser.
import { value as clientFalseValue } from "per-compiler-lib/client";
import { value as serverFalseValue } from "per-compiler-lib/server";

export function PerCompilerValues() {
  return (
    <pre id="per-compiler-values">{JSON.stringify({ clientFalseValue, serverFalseValue })}</pre>
  );
}
