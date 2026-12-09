import type { RscPluginManager } from "@vitejs/plugin-rsc";

type ServerReferences = RscPluginManager["serverReferences"];
type ClaimMeta = Parameters<ServerReferences["replaceClaim"]>[2];

/**
 * A plugin's own server-reference claims in @vitejs/plugin-rsc, deleting only
 * the ones it holds.
 *
 * plugin-rsc rebuilds its whole reference map on every `deleteClaim`
 * (`ServerReferences.deleteClaim` -> `deriveMetaMap`), and a transform that
 * drops its claim for every module without its directive pays that rebuild
 * once per module of the build: quadratic in the module count. Only the
 * owning plugin claims under its name, so an id it never claimed has nothing
 * to delete, and skipping the call leaves plugin-rsc's maps as they were.
 * Tracked per `serverReferences` instance; one that dropped its claims on its
 * own only gets a delete that changes nothing, as before.
 */
export function createOwnServerReferenceClaims(owner: string): {
  replace(manager: RscPluginManager, id: string, meta: ClaimMeta): void;
  delete(manager: RscPluginManager, id: string): void;
} {
  const claimedIds = new WeakMap<ServerReferences, Set<string>>();
  const claimedIdsOf = (references: ServerReferences): Set<string> => {
    let ids = claimedIds.get(references);
    if (!ids) {
      ids = new Set();
      claimedIds.set(references, ids);
    }
    return ids;
  };
  return {
    replace(manager, id, meta) {
      manager.serverReferences.replaceClaim(owner, id, meta);
      claimedIdsOf(manager.serverReferences).add(id);
    },
    delete(manager, id) {
      if (!claimedIdsOf(manager.serverReferences).delete(id)) return;
      manager.serverReferences.deleteClaim(owner, id);
    },
  };
}
