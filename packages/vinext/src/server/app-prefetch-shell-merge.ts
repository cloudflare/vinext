import { createMountedLayoutsHeader } from "./app-mounted-layouts.js";
import { AppElementsWire, type AppElements, type AppElementValue } from "./app-elements.js";

/**
 * The header naming the layouts a static-shell prefetch holds, which a
 * dynamic-on-hover prefetch sends so its render can leave them out. Null when
 * the shell holds none.
 */
export function createPrefetchShellLayoutsHeader(shell: AppElements): string | null {
  return createMountedLayoutsHeader(shell, AppElementsWire.readMetadata(shell).layoutIds);
}

/**
 * A dynamic-on-hover prefetch's whole payload, from the static shell it
 * followed and its dynamic response, which left out the layouts the shell
 * holds. Like Next.js's segment cache, which fills a dynamic request's
 * segments in around the ones it already cached, so the navigation needs no
 * request (test/e2e/app-dir/segment-cache/dynamic-on-hover).
 *
 * Only a layout the response names as left out, rendered for the same
 * segment identity, is taken from the shell. Returns null when one can't be:
 * that payload fits only a client that holds the layout itself.
 */
export function mergeDynamicPrefetchWithShell(
  shell: AppElements,
  dynamic: AppElements,
): AppElements | null {
  const dynamicMetadata = AppElementsWire.readMetadata(dynamic);
  if (dynamicMetadata.skippedLayoutIds.length === 0) return dynamic;
  const shellIdentities = AppElementsWire.readMetadata(shell).bfcacheSegmentIdentities;

  const merged: Record<string, AppElementValue> = { ...dynamic };
  for (const layoutId of dynamicMetadata.skippedLayoutIds) {
    const identity = dynamicMetadata.bfcacheSegmentIdentities[layoutId];
    if (
      !Object.hasOwn(shell, layoutId) ||
      identity === undefined ||
      shellIdentities[layoutId] !== identity
    ) {
      return null;
    }
    merged[layoutId] = shell[layoutId];
  }
  // The payload is whole again, so it commits like any other.
  merged[AppElementsWire.keys.skippedLayoutIds] = [];
  return merged;
}
