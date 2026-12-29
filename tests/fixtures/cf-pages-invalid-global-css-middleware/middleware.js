import { NextResponse } from "next/server";

// Sets a header on every page response, which a failed page keeps.
export function middleware() {
  const response = NextResponse.next();
  response.headers.set("x-from-middleware", "1");
  return response;
}
