// A metadata route's `fetchCache` applies to its fetches, as an App Route's
// does, and to its generateStaticParams: a no-store value validates as 0.
export const fetchCache = "force-no-store";
export const dynamicParams = false;

export async function generateStaticParams() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return [{ id: "1" }];
}

export default async function Image() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return new Response("no-store-image", { headers: { "content-type": "image/png" } });
}
