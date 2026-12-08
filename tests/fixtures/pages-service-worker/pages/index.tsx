// Ported from Next.js: test/e2e/service-worker-pages/pages/index.js
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/service-worker-pages/pages/index.js
import { useEffect, useState } from "react";

export default function Page() {
  const [controller, setController] = useState("default");

  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      setController("unsupported");
      return;
    }
    navigator.serviceWorker
      .register(new URL("../lib/pwa", import.meta.url))
      .then(() => setController("registered"))
      .catch((error: Error) => setController(`error: ${error.message}`));
  }, []);

  return <p id="sw-controller">{controller}</p>;
}
