// Not a metadata route: `js` is not in pageExtensions.
export const contentType = "text/plain";
export default function Icon() {
  return new Response("icon-js");
}
