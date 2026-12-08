const LOCAL_BUSINESS = {
  "@context": "https://schema.org",
  "@type": "LocalBusiness",
  "@id": "https://example.com/#business",
  aggregateRating: { "@type": "AggregateRating", ratingValue: 4.9, reviewCount: 120 },
};

export function generateStaticParams() {
  return [{ locale: "en" }];
}

export default async function RootLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  return (
    <html lang={locale}>
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(LOCAL_BUSINESS) }}
        />
      </head>
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
