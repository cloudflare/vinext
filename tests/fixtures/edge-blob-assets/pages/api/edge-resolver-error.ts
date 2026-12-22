// An edge API route whose asset request a resolver plugin of the dev test
// rejects with an error: the error fails the module's transform rather than
// leaving the URL as written. Without that plugin, no package answers the
// request, so the URL stays as written.
export const config = { runtime: "edge" };

export default async function handler(): Promise<Response> {
  let protocol = "unresolved";
  try {
    protocol = new URL("resolver-error-pkg/data.txt", import.meta.url).protocol;
  } catch {}
  return new Response(protocol);
}
