// An edge page that throws while rendering: Next.js renders the error page
// from this page's edge entry, so it keeps the edge runtime.
export default function EdgeThrows() {
  throw new Error("edge page render failed");
}

export const config = { runtime: "experimental-edge" };
