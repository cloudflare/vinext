// Sets the prerender's internal render-error marker on a valid page, which
// must not fail its prerender.
import { NextResponse } from "next/server";

export function middleware() {
  const response = NextResponse.next();
  response.headers.set("x-vinext-prerender-render-error", "pages-data-methods");
  return response;
}

export const config = { matcher: "/middleware-marked" };
