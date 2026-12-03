/**
 * The warnings Next.js logs while it merges a route's metadata
 * (mergeMetadata in lib/metadata/metadata-resolution-primitives.ts). It
 * collects them in a set for the whole route and logs each one once, after
 * the metadata has resolved (accumulateMetadata in resolve-metadata.ts).
 */
import type { Metadata } from "vinext/shims/metadata";
import { patternToNextFormat } from "../routing/route-validation.js";

const USE_APPLE_WEB_APP =
  "Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata";
const USE_ICONS_APPLE =
  "Use icons.apple instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata";
const VIEWPORT_KEYS = ["themeColor", "colorScheme", "viewport"] as const;

/**
 * The warnings for one segment's `metadata` export or `generateMetadata()`
 * result. `routePattern` is the page's route pattern; the message names it
 * the way Next.js names `workStore.route`, e.g. `/blog/[slug]`.
 */
export function addAppMetadataWarnings(
  warnings: Set<string>,
  metadata: Metadata | null,
  routePattern: string,
): void {
  if (!metadata) return;
  const fields = metadata as Record<string, unknown>;
  const other = fields.other;
  if (other && typeof other === "object") {
    if ("apple-touch-fullscreen" in other) warnings.add(USE_APPLE_WEB_APP);
    if ("apple-touch-icon-precomposed" in other) warnings.add(USE_ICONS_APPLE);
  }
  if ("apple-touch-fullscreen" in fields) warnings.add(USE_APPLE_WEB_APP);
  if ("apple-touch-icon-precomposed" in fields) warnings.add(USE_ICONS_APPLE);
  for (const key of VIEWPORT_KEYS) {
    if (fields[key] != null) {
      warnings.add(
        `Unsupported metadata ${key} is configured in metadata export in ${patternToNextFormat(routePattern)}. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport`,
      );
    }
  }
}

/** The warnings for a route's resolved segment metadata, logged once each. */
export function warnAppMetadata(
  metadataList: readonly (Metadata | null | undefined)[],
  routePattern: string,
): void {
  const warnings = new Set<string>();
  for (const metadata of metadataList)
    addAppMetadataWarnings(warnings, metadata ?? null, routePattern);
  for (const warning of warnings) console.warn(`[vinext] ${warning}`);
}
