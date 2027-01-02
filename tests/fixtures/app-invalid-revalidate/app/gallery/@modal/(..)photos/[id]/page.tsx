// Next.js names a slot's interception page without its slot:
// /gallery/(..)photos/[id].
export default async function Page() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "4" } });
  return <p>photo in gallery modal</p>;
}
