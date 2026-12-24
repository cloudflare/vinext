// Built by tests/server-externals-manifest.test.ts. None of these packages is
// installed.
import configExternal from "config-external-missing";
import pluginExternal from "plugin-external-missing";
import probedExternal from "probed-external-missing";
import mixed from "mixed-missing";
// A plugin probes "rewritten-target-missing", then resolves this import to it.
import rewritten from "rewritten-source-missing";
import lib from "./lib.js";
import requiredOptional from "./optional.cjs";

export default [
  configExternal,
  pluginExternal,
  probedExternal,
  mixed,
  rewritten,
  lib,
  requiredOptional,
];

// Names the rewritten import's target without importing it.
export const rewrittenTarget = "rewritten-target-missing";
export function callLocalRequire(require) {
  return require("rewritten-target-missing");
}

// Guarded imports the bundler can't resolve, like sharp's
// `require("@img/sharp-libvips-dev/include")`.
export async function loadOptional() {
  let guarded = null;
  try {
    guarded = await import("guarded-missing/include");
  } catch {
    // Optional.
  }
  let mixedOptional = null;
  try {
    mixedOptional = await import("mixed-missing/optional");
  } catch {
    // Optional, but `mixed-missing` itself is imported unguarded above.
  }
  let importerOptional = null;
  try {
    importerOptional = await import("importer-external-missing");
  } catch {
    // Optional here, but `lib.js` imports it unguarded.
  }
  let resolvedOnly = null;
  try {
    resolvedOnly = await import("resolved-only-external-missing");
  } catch {
    // The `external` option takes it only once Rolldown can't resolve it.
  }
  let probedOptional = null;
  try {
    probedOptional = await import("probed-dynamic-external-missing");
  } catch {
    // A plugin resolves it first, then externalizes it anyway.
  }
  let optionsExternal = null;
  try {
    optionsExternal = await import("options-external-missing");
  } catch {
    // A plugin's `options` hook installs the `external` function that takes it.
  }
  return [guarded, mixedOptional, importerOptional, resolvedOnly, probedOptional, optionsExternal];
}
