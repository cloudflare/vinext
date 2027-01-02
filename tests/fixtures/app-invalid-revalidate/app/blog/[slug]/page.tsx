// The error names the route, not the requested pathname.
export default async function Page() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return <p>blog post</p>;
}
