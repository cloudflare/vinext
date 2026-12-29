import { connection } from "next/server";
import { Save } from "./save";

export default async function Page() {
  await connection();
  return (
    <>
      <input aria-label="Draft" />
      <Save />
    </>
  );
}
