// The route's generateStaticParams runs for its dynamicParams = false check,
// with the route's work store.
export const dynamicParams = false;

export async function generateStaticParams() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return [{ id: "1" }];
}

export default function Image() {
  return new Response("image", { headers: { "content-type": "image/png" } });
}
