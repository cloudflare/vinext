import type { NextRequest } from "next/server";

export const config = { runtime: "edge" };

// Reports the method an edge Pages API route sees, for raw-method requests (TRACE).
export default function handler(req: NextRequest) {
  return Response.json({ method: req.method });
}
