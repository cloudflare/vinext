// A static Pages Router page whose `_app` sends a redirect before its
// getStaticProps throws. `next build` still fails for the error.
export async function getStaticProps(): Promise<{ props: object }> {
  throw new Error("boom from getStaticProps after _app sent the response");
}

export default function Page(): React.ReactNode {
  return <h1>never rendered</h1>;
}
