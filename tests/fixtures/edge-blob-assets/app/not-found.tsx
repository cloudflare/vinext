// Its own runtime puts Next.js's `/_not-found/page` entry on the edge, but a
// Node.js page that calls `notFound()` renders it in its own compilation,
// where the URL stays a `file:` URL.
export const runtime = "edge";

export default async function NotFound() {
  let protocol = "unresolved";
  let text = "";
  try {
    const url = new URL("../src/text-file.txt", import.meta.url);
    protocol = url.protocol;
    if (protocol === "blob:") text = await (await fetch(url)).text();
  } catch {}
  return (
    <p id="not-found-asset" data-protocol={protocol}>
      {text}
    </p>
  );
}
