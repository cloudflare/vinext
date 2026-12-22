import "../marker";

// An HMR boundary for ../marker: its updates stop here.
if (import.meta.hot) {
  import.meta.hot.accept("../marker", () => {});
}

// Reads the global, since this module isn't re-evaluated when ../marker is.
export async function GET() {
  return Response.json({
    marker: (globalThis as { __vinextPrivateDevBoundaryMarker?: string })
      .__vinextPrivateDevBoundaryMarker,
  });
}
