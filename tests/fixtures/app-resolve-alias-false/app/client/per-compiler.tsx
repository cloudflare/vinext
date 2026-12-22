"use client";

// next.config.mjs's webpack hook aliases 'per-compiler-lib/client' to `false`
// for the client compiler and 'per-compiler-lib/server' for the server
// compiler. SSR takes the server compiler's aliases, the browser the client's.
import { value as clientFalseValue } from "per-compiler-lib/client";
import { value as serverFalseValue } from "per-compiler-lib/server";

export function PerCompilerValues() {
  return (
    <pre id="per-compiler-values">
      {JSON.stringify({ clientFalseValue, serverFalseIsUndefined: serverFalseValue === undefined })}
    </pre>
  );
}
