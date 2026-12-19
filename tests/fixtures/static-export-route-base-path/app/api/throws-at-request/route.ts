// Not static, so the export never renders it for itself.
export async function GET(): Promise<Response> {
  throw new Error("route handler reached through a rewrite failed");
}
