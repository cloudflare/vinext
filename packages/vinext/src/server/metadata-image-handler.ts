/**
 * The error Next.js gives a metadata image route (`icon`, `apple-icon`,
 * `opengraph-image`, `twitter-image`) without a default export function: the
 * file name alone made it a route, which most often means a shared component
 * named like one (`app/components/icon.tsx`).
 *
 * Ported from Next.js: packages/next/src/lib/metadata/get-metadata-image-handler.ts
 * (vercel/next.js#102835).
 */
export function getMetadataImageHandlerError(filePath: string): Error {
  return new Error(
    `"${filePath}" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".\nRead more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component`,
  );
}

/**
 * The error Next.js 16.4.6 gives any other dynamic metadata route (sitemap,
 * robots, manifest) whose default export is not a function.
 *
 * Ported from Next.js: `errorOnBadHandler` in
 * packages/next/src/build/webpack/loaders/next-metadata-route-loader.ts
 */
export function getMetadataRouteMissingDefaultError(filePath: string): Error {
  return new Error(`Default export is missing in ${JSON.stringify(filePath)}`);
}
