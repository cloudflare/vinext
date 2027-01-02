"use server";

// Posted to a route miss, Next.js runs it in its /_not-found page, the route
// its error names.
export async function fetchWithInvalidRevalidate() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "2" } });
}
