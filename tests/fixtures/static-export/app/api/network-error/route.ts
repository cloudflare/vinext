export const dynamic = "force-static";

// Status 0 is below 400, so Next.js's exportAppRoute writes its empty body.
export function GET() {
  return Response.error();
}
