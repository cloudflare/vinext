"use server";

// Imported by the service worker, which must get a Server Function reference
// rather than this body, as in Next.js's browser graph.
export async function recordVisit() {
  return "service-worker-server-action-body";
}
