export async function GET() {
  // @ts-expect-error -- deliberately invalid
  await fetch("data:text/plain,hello", { next: { revalidate: "1" } });
  return new Response("route handler");
}
