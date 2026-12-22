// Next.js analyses dynamic metadata files with an empty config during route
// discovery, so `instant` alone fails here even with cacheComponents on.
export const instant = false;

export default function robots() {
  return { rules: { userAgent: "*", allow: "/" } };
}
