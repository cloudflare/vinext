import { NextResponse, type NextRequest } from "next/server";

// A middleware rewrite to a public file with a status that has no body.
export function middleware(request: NextRequest) {
  return NextResponse.rewrite(new URL("/auth/notes.txt", request.url), { status: 205 });
}

export const config = { matcher: ["/auth/reset"] };
