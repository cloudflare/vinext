export default async function RedirectSupersededTargetPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <h1 id="redir-target">Redirect target {id}</h1>;
}
