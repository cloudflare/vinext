"use client";

// 'some-lib' is aliased to `false` in next.config.mjs. In client components
// (SSR and the browser) imports of it resolve to an empty module too.
import { useEffect } from "react";
import * as namespaceImport from "some-lib";
import { someExport as namedImport } from "some-lib";
import defaultImport from "some-lib";
// An export name that is a string, with a `%` in it.
import { "a%b" as percentImport } from "some-lib";
import { dependencyValues } from "optional-dep-user";
import { dependencyOverriddenValue } from "override-dep-user";

export function ClientValues() {
  useEffect(() => {
    const worker = new Worker(new URL("./alias-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (event) => {
      document.getElementById("worker-values")!.textContent = event.data;
      worker.terminate();
    };
    return () => worker.terminate();
  }, []);

  return (
    <>
      <pre id="client-values">
        {JSON.stringify({
          namespaceImport,
          namedImportIsUndefined: namedImport === undefined && percentImport === undefined,
          defaultImportIsUndefined: defaultImport === undefined,
        })}
      </pre>
      <pre id="dependency-values">{JSON.stringify(dependencyValues)}</pre>
      <pre id="override-values">{JSON.stringify({ value: dependencyOverriddenValue })}</pre>
      <pre id="worker-values" />
    </>
  );
}
