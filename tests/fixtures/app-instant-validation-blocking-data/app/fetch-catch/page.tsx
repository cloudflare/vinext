export default async function Page() {
  const response = await fetch("data:text/plain,catch").catch(() => null);
  return <main>Blocks on a fetch with catch() outside Suspense: {response?.status}</main>;
}
