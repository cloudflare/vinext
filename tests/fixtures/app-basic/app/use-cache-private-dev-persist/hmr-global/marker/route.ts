import { marker } from "../marker";

export async function GET() {
  return Response.json({ marker });
}
