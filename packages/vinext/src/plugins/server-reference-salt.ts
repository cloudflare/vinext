import { createHash } from "node:crypto";
import type { RscPluginManager } from "@vitejs/plugin-rsc";

const saltedServerReferences = new WeakSet<RscPluginManager["serverReferences"]>();

/**
 * Like Next.js, salt Server Action ids with the build's Server Actions
 * encryption key.
 *
 * Ported from Next.js: generate_server_reference_id in
 * crates/next-custom-transforms/src/transforms/server_actions.rs hashes
 * `hash_salt + file_name + ":" + export_name`, and both bundlers pass the
 * encryption key as `hash_salt` (`serverReferenceHashSalt` in
 * build/webpack-config.ts, `project.encryption_key()` in
 * crates/next-api/src/app.rs). A clean build without a cached key or
 * NEXT_SERVER_ACTIONS_ENCRYPTION_KEY therefore gives every action a new id,
 * so a tab opened before a deploy gets action-not-found instead of running
 * the action on the new deployment. A stable key keeps the ids stable.
 *
 * @vitejs/plugin-rsc derives a build's reference key from the module path
 * alone, in `serverReferences.resolve`. Every environment (rsc, ssr, client)
 * and the server-references manifest take the key from that one method on the
 * shared manager, as do vinext's "use cache" and worker "use server"
 * transforms, so salting its result keeps them all in agreement.
 */
export function saltServerReferenceKeys(manager: RscPluginManager, encryptionKey: string): void {
  const serverReferences = manager.serverReferences;
  // The salt is fixed once per manager, so a second configResolved pass
  // can't give one build two sets of ids.
  if (saltedServerReferences.has(serverReferences)) return;
  saltedServerReferences.add(serverReferences);

  const resolve = serverReferences.resolve.bind(serverReferences);
  serverReferences.resolve = (id, serverEnvironmentName) => {
    const reference = resolve(id, serverEnvironmentName);
    // Same condition as plugin-rsc's own key: in dev the key is the module
    // URL the dev server loads the action from.
    if (manager.config.command !== "build") return reference;
    return {
      ...reference,
      // Same length and alphabet as plugin-rsc's own key. The encryption key
      // itself never reaches the output, only this truncated hash.
      referenceKey: createHash("sha256")
        .update(encryptionKey)
        .update("\0")
        .update(manager.toRelativeId(reference.importId))
        .digest("hex")
        .slice(0, 12),
    };
  };
}
