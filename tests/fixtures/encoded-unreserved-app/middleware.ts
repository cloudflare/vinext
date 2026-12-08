import { NextResponse, type NextRequest } from "next/server";

// Compares the pathname directly, with no matcher.
export default function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const response =
    pathname === "/admin" || pathname === "/members/photo.png"
      ? new NextResponse("Forbidden", { status: 403 })
      : NextResponse.next();
  response.headers.set("x-seen-pathname", pathname);
  return response;
}
