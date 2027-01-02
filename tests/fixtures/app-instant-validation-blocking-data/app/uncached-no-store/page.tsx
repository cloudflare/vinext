export default async function Page() {
  const response = await fetch("data:text/plain,no-store", { cache: "no-store" });
  return <main>Blocks on a no-store fetch outside Suspense: {await response.text()}</main>;
}
