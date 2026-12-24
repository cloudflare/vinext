// 'some-lib' is aliased to `false` in next.config.mjs.
// Turbopack resolves the dynamic import to `{}`.
export async function GET() {
  const mod = await import("some-lib");
  return Response.json({
    dynamicImport: mod,
  });
}
