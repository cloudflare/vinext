/**
 * The warnings Next.js logs while it merges a route's metadata
 * (mergeMetadata in lib/metadata/metadata-resolution-primitives.ts). It
 * collects them in a set for the whole route as each segment's metadata
 * merges, and logs each one once after the metadata has resolved
 * (accumulateMetadata in resolve-metadata.ts).
 */
import type { MetadataMergeKeyCallback } from "vinext/shims/metadata";
import { patternToNextFormat } from "../routing/route-validation.js";

const USE_APPLE_WEB_APP =
  "Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata";
const USE_ICONS_APPLE =
  "Use icons.apple instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata";

/**
 * The warnings for a route, collected as each segment's `metadata` export or
 * `generateMetadata()` result merges and logged once each. `routePattern` is
 * the page's route pattern; the message names it the way Next.js names
 * `workStore.route`, e.g. `/blog/[slug]`.
 */
export function createAppMetadataWarnings(routePattern: string): {
  /** Pass as the merge's `onMergeKey`. */
  collect: MetadataMergeKeyCallback;
  /** Log the warnings collected so far that weren't logged yet. */
  log: () => void;
} {
  const warnings = new Set<string>();
  const logged = new Set<string>();
  return {
    collect(key, value) {
      switch (key) {
        case "other":
          if (value && typeof value === "object") {
            if ("apple-touch-fullscreen" in value) warnings.add(USE_APPLE_WEB_APP);
            if ("apple-touch-icon-precomposed" in value) warnings.add(USE_ICONS_APPLE);
          }
          return;
        case "apple-touch-fullscreen":
          warnings.add(USE_APPLE_WEB_APP);
          return;
        case "apple-touch-icon-precomposed":
          warnings.add(USE_ICONS_APPLE);
          return;
        case "themeColor":
        case "colorScheme":
        case "viewport":
          if (value != null) {
            warnings.add(
              `Unsupported metadata ${key} is configured in metadata export in ${patternToNextFormat(routePattern)}. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport`,
            );
          }
          return;
        default:
          return;
      }
    },
    log() {
      for (const warning of warnings) {
        if (logged.has(warning)) continue;
        logged.add(warning);
        console.warn(`[vinext] ${warning}`);
      }
    },
  };
}
