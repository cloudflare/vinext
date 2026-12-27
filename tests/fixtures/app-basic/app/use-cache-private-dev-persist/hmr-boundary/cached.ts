export async function getPrivateBoundaryMarker() {
  "use cache: private";
  const marker = (globalThis as { __vinextPrivateDevBoundaryMarker?: string })
    .__vinextPrivateDevBoundaryMarker;
  return `${marker}:${Math.random()}`;
}
