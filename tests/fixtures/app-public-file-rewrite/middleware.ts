import { NextResponse, type NextRequest } from "next/server";

// Middleware rewrites to public files with a status that has no body. The
// production tests remove gone.txt from the build output after the build.
const destinations: Record<string, string> = {
  "/auth/reset": "/auth/notes.txt",
  "/auth/gone": "/auth/gone.txt",
};

export function middleware(request: NextRequest) {
  if (request.nextUrl.pathname === "/auth/whole") {
    // A rewrite that drops the request's Range header.
    const headers = new Headers(request.headers);
    headers.delete("range");
    return NextResponse.rewrite(new URL("/auth/notes.txt", request.url), {
      request: { headers },
    });
  }
  const destination = destinations[request.nextUrl.pathname];
  if (!destination) return NextResponse.next();
  return NextResponse.rewrite(new URL(destination, request.url), { status: 205 });
}

export const config = { matcher: ["/auth/reset", "/auth/gone", "/auth/whole"] };
