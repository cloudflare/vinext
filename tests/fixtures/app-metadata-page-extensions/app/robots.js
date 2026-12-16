// Not a metadata route: `js` is not in pageExtensions.
export default function robots() {
  return { rules: { userAgent: "*", allow: "/" } };
}
