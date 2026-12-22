// Throws within the task: Next.js's exportAppRoute rethrows it and the build
// fails, unlike a dynamic-usage bailout.
export function GET(): Response {
  throw new Error("route handler failed while prerendering");
}
