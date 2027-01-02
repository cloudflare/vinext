// A static page that a `beforeFiles` rewrite in next.config.mjs moves to a
// page that throws. `next build` renders this page itself, and succeeds.
export const dynamic = "force-static";

export default function Page(): React.ReactNode {
  return <p>rewrite source</p>;
}
