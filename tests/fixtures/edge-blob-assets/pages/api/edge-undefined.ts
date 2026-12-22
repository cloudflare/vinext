// An edge API route whose `config` holds an `undefined` value and an empty
// string key, which Next.js's static extractor accepts: the route is edge and
// serves its asset.
export const config = { runtime: "edge", maxDuration: undefined, "": 1 };

export default async function handler(): Promise<Response> {
  return fetch(new URL("../../src/text-file.txt", import.meta.url));
}
