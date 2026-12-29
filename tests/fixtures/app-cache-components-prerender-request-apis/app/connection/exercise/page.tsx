import { connection } from "next/server";

export default async function Page() {
  await connection();
  // The prerender must never get here.
  if (process.env.NEXT_PHASE === "phase-production-build") {
    throw new Error("ran past connection() while prerendering");
  }
  return <p id="sentinel">after connection</p>;
}
