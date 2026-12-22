// Next.js analyses the root not-found as `/_not-found/page`, and the RSC
// transform's check doesn't cover it, so `instant` alone fails here
// through the static check when cacheComponents is off.
export const instant = false;

export default function NotFound() {
  return <p>Instant on not-found</p>;
}
