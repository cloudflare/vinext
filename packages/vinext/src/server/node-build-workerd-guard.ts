/**
 * Imported first by the App Router server entry of a build made without
 * `cloudflare()` (or Nitro), whose default export is the Node request handler
 * function. Wrangler wraps a function default export as a WorkerEntrypoint
 * class (`class extends ENTRY`), so loading that build in workerd failed with
 * an opaque "Class extends value async function ... is not a constructor"
 * (cloudflare/vinext#3185). Fail here first, with the fix, instead.
 */
export const NODE_BUILD_IN_WORKERD_MESSAGE =
  "[vinext] This server build targets Node.js and cannot run on Cloudflare Workers: " +
  "add cloudflare() to vite.config and rebuild. Import it from " +
  '"@cloudflare/vite-plugin" and list it in plugins as ' +
  'cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }), ' +
  "or run `vinext init --platform=cloudflare`.";

/** Workerd reports this fixed user agent, as Cloudflare documents. */
export function isRunningInWorkerd(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { userAgent?: unknown }).userAgent === "Cloudflare-Workers"
  );
}

if (isRunningInWorkerd()) {
  throw new Error(NODE_BUILD_IN_WORKERD_MESSAGE);
}
