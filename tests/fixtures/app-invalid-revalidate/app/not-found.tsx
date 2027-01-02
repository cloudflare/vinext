// Next.js renders a route miss's 404 as /_not-found, the route its errors name.
export default async function NotFound() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return <p>not found</p>;
}
