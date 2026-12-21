"use client";

// 'some-lib' is aliased to `false` in next.config.mjs. In client components
// (SSR and the browser) imports of it resolve to an empty module too.
import * as namespaceImport from "some-lib";
import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";

export function ClientValues() {
  return (
    <pre id="client-values">
      {JSON.stringify({
        namespaceImport,
        namedImportIsUndefined: namedImport === undefined,
        defaultImportIsUndefined: defaultImport === undefined,
      })}
    </pre>
  );
}
