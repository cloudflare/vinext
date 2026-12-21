"use client";
// Ported from Next.js:
// test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-client/page.tsx
import { useEffect } from "react";

export default function Page() {
  useEffect(() => {
    if (process.env.NODE_ENV === "development") {
      innerFunction();
    }
  }, []);
  return <p id="client">Hello Source Maps</p>;
}

function innerFunction() {
  innerArrowFunction();
}

const innerArrowFunction = () => {
  require("../separate-file");
};
