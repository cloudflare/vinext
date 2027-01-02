export default async function Page({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  return (
    <p id="same-owner-sidebar">
      same owner sidebar <span id="same-owner-sidebar-slug">{slug.join("/")}</span>
    </p>
  );
}
