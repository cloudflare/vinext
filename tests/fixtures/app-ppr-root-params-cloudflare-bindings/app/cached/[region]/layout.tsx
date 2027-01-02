// A third root layout, whose generator reads the Workers Cache API's
// `caches.default`: a Workers global the local Node build doesn't have.
export async function generateStaticParams() {
  const cache = (globalThis as unknown as { caches: { default: Cache } }).caches.default;
  const response = await cache.match("https://example.com/regions");
  return response ? await response.json() : [{ region: "eu" }];
}

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
