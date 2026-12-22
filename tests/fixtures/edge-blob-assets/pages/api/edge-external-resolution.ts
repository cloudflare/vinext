// An edge API route whose asset request a resolver plugin of the dev test
// resolves to an external virtual module, though the package has a file at
// that path: the external module names no file to bundle, so the URL stays as
// written. Without that plugin, the request resolves to the package's file.
export const config = { runtime: "edge" };

export default async function handler(): Promise<Response> {
  let protocol = "unresolved";
  try {
    protocol = new URL("my-pkg/hello/world.json", import.meta.url).protocol;
  } catch {}
  return new Response(protocol);
}
