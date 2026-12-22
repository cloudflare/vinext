export default async function Page({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  return (
    <p id="nested-suffix-sidebar">
      nested suffix sidebar <span id="nested-suffix-sidebar-slug">{slug.join("/")}</span>
    </p>
  );
}
