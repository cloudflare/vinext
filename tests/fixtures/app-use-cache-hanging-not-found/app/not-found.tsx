// The not-found page awaits a "use cache" fill that never settles, and
// catches the timeout error. Next.js prerenders it as `/_not-found`, and the
// build fails like any other page's. The app has no other page, so only the
// build's 404 render reaches this fill.
async function getCachedData(): Promise<string> {
  "use cache";

  await new Promise<void>(() => {});

  return "data";
}

export default async function NotFound() {
  try {
    const data = await getCachedData();

    return <p id="result">{data}</p>;
  } catch (error) {
    return <p id="result">Error: {(error as Error).message}</p>;
  }
}
