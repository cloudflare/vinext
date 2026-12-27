import { useRef } from "react";
import { Html, Head, Main, NextScript } from "next/document";

// A hook in `_document` puts the document render on the app's React too.
export default function Document() {
  const marker = useRef("split-react-document-ok");
  return (
    <Html lang="en">
      <Head>
        <meta name="split-react-document" content={marker.current} />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
