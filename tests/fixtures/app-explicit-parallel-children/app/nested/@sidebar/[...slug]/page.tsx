export default async function Page({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  return (
    <p id="nested-sidebar">
      nested sidebar <span id="nested-sidebar-slug">{slug.join("/")}</span>
    </p>
  );
}
