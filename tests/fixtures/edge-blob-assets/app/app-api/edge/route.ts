export const runtime = "edge";

export function GET(): Promise<Response> {
  return fetch(new URL("../../../src/vercel.png", import.meta.url));
}
