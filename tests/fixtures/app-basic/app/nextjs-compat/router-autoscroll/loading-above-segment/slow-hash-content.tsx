import { connection } from "next/server";

// A slow page with a hash target far down, for routes that put a layout or
// template between the loading.tsx segment and the page.
export async function SlowHashContent({ id }: { id: string }) {
  await connection();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return (
    <>
      <div id={id}>Slow page</div>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={index}>{index}</div>
      ))}
      <div id="hash-target">Hash target</div>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={`after-${index}`}>{index}</div>
      ))}
    </>
  );
}
