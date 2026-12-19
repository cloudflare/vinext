export const dynamic = "force-dynamic";

export default async function IPage() {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return <p id="i">Hello I</p>;
}
