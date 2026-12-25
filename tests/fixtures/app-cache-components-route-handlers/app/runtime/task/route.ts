export async function GET() {
  await new Promise((r) => setTimeout(r, 10));
  return Response.json({ random: Math.random() });
}
