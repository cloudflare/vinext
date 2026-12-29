import { connection } from "next/server";

export async function GET() {
  await connection();
  return new Response(String(Date.now()));
}
