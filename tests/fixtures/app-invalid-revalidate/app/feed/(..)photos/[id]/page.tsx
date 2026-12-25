// Next.js renders an interception as its own page, /feed/(..)photos/[id],
// the route its errors name.
export default async function Page() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "3" } });
  return <p>photo in feed</p>;
}
