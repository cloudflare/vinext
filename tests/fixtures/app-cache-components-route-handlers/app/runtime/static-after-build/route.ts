// Waits a task only while the build prerenders it, so the build leaves it
// dynamic and the server's first run is the one that stores it.
export async function GET() {
  if (process.env.NEXT_PHASE === "phase-production-build") {
    await new Promise((r) => setTimeout(r, 10));
  }
  return Response.json({ random: Math.random() });
}
