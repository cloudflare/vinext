// Next.js's prerender leaves a "use cache: private" call hanging: it can read
// runtime data.
async function getPrivateValue() {
  "use cache: private";
  return "private value";
}

export default async function Page() {
  return <main>Blocks on a private cache outside Suspense: {await getPrivateValue()}</main>;
}
