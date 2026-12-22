export default async function Page() {
  const response = await fetch("data:text/plain,finally").finally(() => {});
  return <main>Blocks on a fetch with finally() outside Suspense: {response.status}</main>;
}
