// Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/fixtures/fetch
export default async function Page() {
  // @ts-expect-error -- deliberately invalid, as in the Next.js fixture
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return <p>hello world</p>;
}
