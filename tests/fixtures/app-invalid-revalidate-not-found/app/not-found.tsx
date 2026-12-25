// The root layout's force-no-store replaces this value with 0 before Next.js
// validates it, so the route miss renders.
export default async function NotFound() {
  const response = await fetch("data:text/plain,not-found-value", {
    // @ts-expect-error -- deliberately invalid
    next: { revalidate: "1" },
  });
  return <p id="data">{await response.text()}</p>;
}
