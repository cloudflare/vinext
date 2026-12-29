// Returns Response.redirect(), whose headers are immutable.
export function GET(): Response {
  return Response.redirect("https://example.com/target", 307);
}
