export async function GET(_request: Request, ctx: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await ctx.params;
  return Response.json({ route: "catch-all", rest });
}

export async function POST(_request: Request, ctx: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await ctx.params;
  return Response.json({ route: "catch-all", rest });
}
