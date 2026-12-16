export function generateStaticParams() {
  return [{ locale: "en" }, { locale: "nl" }];
}

export default async function Page({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  return <p>proxy redirect: {locale}</p>;
}
