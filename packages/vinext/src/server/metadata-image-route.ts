export function isImageMetadataRoute(route: { type: string }): boolean {
  return (
    route.type === "icon" ||
    route.type === "apple-icon" ||
    route.type === "opengraph-image" ||
    route.type === "twitter-image"
  );
}

// Mirrors Next.js's getMetadataImageHandlerError (vercel/next.js#102835).
export function createMetadataImageHandlerError(filePath: string): Error {
  return new Error(
    `"${filePath}" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".\nRead more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component`,
  );
}
