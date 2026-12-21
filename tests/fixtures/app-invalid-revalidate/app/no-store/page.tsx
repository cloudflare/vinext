// Next.js validates the revalidate value left after `cache: "no-store"`
// replaces it with 0, so this fetch is accepted.
export default async function Page() {
  const response = await fetch("data:text/plain,no-store-value", {
    cache: "no-store",
    // @ts-expect-error -- deliberately invalid
    next: { revalidate: "1" },
  });
  return <p id="data">{await response.text()}</p>;
}
