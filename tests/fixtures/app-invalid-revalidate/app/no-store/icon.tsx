// A metadata route's `fetchCache` applies to its fetches, as an App Route's
// does: a no-store value validates as 0.
export const fetchCache = "force-no-store";

export default async function Icon() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return new Response("no-store-icon", { headers: { "content-type": "image/png" } });
}
