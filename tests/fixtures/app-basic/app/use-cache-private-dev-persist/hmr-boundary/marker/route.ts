import "../marker";

// Reads the global, since this module isn't re-evaluated when ../marker is.
export async function GET() {
  return Response.json({
    marker: (globalThis as { __vinextPrivateDevBoundaryMarker?: string })
      .__vinextPrivateDevBoundaryMarker,
  });
}
