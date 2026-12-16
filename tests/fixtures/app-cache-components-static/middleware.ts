// A bare fetch in middleware belongs to the middleware, not to the page it
// lets through, so it doesn't make /middleware-fetch dynamic.
export async function middleware() {
  await (await fetch("data:text/plain,middleware-value")).text();
}

export const config = { matcher: "/middleware-fetch" };
