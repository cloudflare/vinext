export default async function Page() {
  const response = await fetch("data:text/plain,uncached");
  return <main>Blocks on an uncached fetch outside Suspense: {await response.text()}</main>;
}
