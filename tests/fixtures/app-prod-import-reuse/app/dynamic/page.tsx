import { connection } from "next/server";

export const dynamic = "force-dynamic";

export default async function DynamicPage() {
  await connection();
  return <h1 id="dynamic">Dynamic {Date.now()}</h1>;
}
