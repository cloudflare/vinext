import { useState } from "react";
import Link from "next/link";
import Script from "next/script";

export default function ScriptPageBefore() {
  const [mounted, setMounted] = useState(true);

  return (
    <main>
      <h1>Page Before Interactive</h1>
      {mounted ? (
        <Script id="page-before" src="/page-before-script.js" strategy="beforeInteractive" />
      ) : null}
      <Script id="page-before-inline" strategy="beforeInteractive">
        {`window.__vinextPageBeforeInlineExecutions = (window.__vinextPageBeforeInlineExecutions || 0) + 1;`}
      </Script>
      <Script id="page-after" src="/page-after-script.js" />
      <button type="button" onClick={() => setMounted((value) => !value)}>
        Toggle page script
      </button>
      <Link href="/script-navigation-target">Navigate to script target</Link>
    </main>
  );
}
