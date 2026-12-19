import { Suspense } from "react";
import { hmrValue } from "./value";

async function getPrivateValue() {
  "use cache: private";
  return `${hmrValue}:${Math.random()}`;
}

async function PrivateValue() {
  return <p id="value">{await getPrivateValue()}</p>;
}

export default function Page() {
  return (
    <>
      <p id="module">{hmrValue}</p>
      <Suspense fallback={<p>Loading...</p>}>
        <PrivateValue />
      </Suspense>
    </>
  );
}
