export const dynamic = "force-dynamic";

// No loading.tsx: the navigation stays pending, with the response's headers
// received, until this page resolves.
export default async function SlowBlockingPage() {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return <h1 id="scroll-back-pending-blocking">Slow</h1>;
}
