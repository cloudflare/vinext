export async function getPrivateMarker() {
  "use cache: private";
  const marker = (globalThis as { __vinextPrivateDevMarker?: string }).__vinextPrivateDevMarker;
  return `${marker}:${Math.random()}`;
}
