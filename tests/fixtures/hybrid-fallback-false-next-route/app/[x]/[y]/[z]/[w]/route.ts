// Lists a path that only reaches a Pages route.
export function generateStaticParams() {
  return [{ x: "gen", y: "x", z: "y", w: "handler-gen" }];
}

export function GET() {
  return new Response("app handler gen");
}
