// Returns an error status within the task. Next.js keeps the route dynamic
// (exportAppRoute stores only a status below 400, or 404).
export function GET(): Response {
  return new Response("unavailable", { status: 503 });
}
