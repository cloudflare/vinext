// An edge page that throws while rendering. Next.js renders its error page
// from this page's edge entry without `renderOpts.err`
// (build/templates/edge-ssr.ts), so the 404 page the notFound /500 hands the
// error to has no `err` either.
export default function EdgeThrows(): never {
  throw new Error("edge page render failed with a secret detail");
}

export const config = { runtime: "experimental-edge" };
