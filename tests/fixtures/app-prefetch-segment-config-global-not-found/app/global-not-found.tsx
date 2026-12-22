// global-not-found is not a route segment module, so Next.js never analyses
// its exports as route segment config.
export const prefetch = "not-a-prefetch-value";

export default function GlobalNotFound() {
  return (
    <html>
      <body>
        <p id="global-not-found">Global not found with a prefetch export</p>
      </body>
    </html>
  );
}
