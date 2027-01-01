import Script from "next/script";

// Ported from Next.js: test/e2e/script-loader/pages/index.js and page3.js
export default function ScriptPlacementPage() {
  return (
    <div>
      <h1>Script Placement</h1>
      <Script id="placement-after-interactive" src="/script-placement.js?after-interactive" />
      <Script
        id="placement-lazy-onload"
        src="/script-placement.js?lazy-onload"
        strategy="lazyOnload"
      />
    </div>
  );
}
