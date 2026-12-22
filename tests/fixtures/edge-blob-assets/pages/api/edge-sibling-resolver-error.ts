// An edge API route whose bare asset request names both a file next to it
// (my-pkg/hello/shadowed.json) and an installed package (my-pkg), which a
// resolver plugin of the dev test rejects with an error: the error fails the
// module's transform rather than falling back to the file next to the route.
// Without that plugin, the file next to the route wins over the package.
export const config = { runtime: "edge" };

export default async function handler(): Promise<Response> {
  return fetch(new URL("my-pkg/hello/shadowed.json", import.meta.url));
}
