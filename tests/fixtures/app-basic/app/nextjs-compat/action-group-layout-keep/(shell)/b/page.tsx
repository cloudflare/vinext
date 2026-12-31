import { connection } from "next/server";
import { Save } from "../../save";

export default async function Page() {
  await connection();
  return (
    <>
      <h1 id="group-layout-page">b</h1>
      <Save />
    </>
  );
}
