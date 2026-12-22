// 192.0.2.1 is a documentation address (TEST-NET-1) that never answers. Like
// Next.js, the build leaves this fetch unissued instead of waiting on it.
export default async function Page() {
  const response = await fetch("http://192.0.2.1/");
  return <main>Blocks on an unanswered fetch outside Suspense: {response.status}</main>;
}
