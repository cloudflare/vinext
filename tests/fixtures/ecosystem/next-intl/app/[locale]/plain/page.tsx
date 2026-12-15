import { setRequestLocale } from "next-intl/server";

// Locale is the first URL segment, which next-intl's localePrefix "never"
// middleware redirects away from. generateStaticParams still has to prerender
// these concrete paths. https://github.com/cloudflare/vinext/issues/5238
export function generateStaticParams() {
  return [{ locale: "en" }, { locale: "de" }];
}

export default async function PlainPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  return <h1 data-testid="plain-locale">{locale}</h1>;
}
