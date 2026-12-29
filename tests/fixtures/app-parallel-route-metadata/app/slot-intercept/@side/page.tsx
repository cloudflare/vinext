export const metadata = { title: "slot intercept side title" };

export async function generateViewport() {
  await Promise.resolve();
  throw new Error("slot intercept side viewport error");
}

export default function Page() {
  return <p>side page</p>;
}
