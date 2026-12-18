import { Suspense } from "react";
import { getPrivateMarker } from "./cached";
import { marker } from "./marker";

async function PrivateValue() {
  return <p id="value">{await getPrivateMarker()}</p>;
}

export default function Page() {
  return (
    <>
      <p id="module">{marker}</p>
      <Suspense fallback={<p>Loading...</p>}>
        <PrivateValue />
      </Suspense>
    </>
  );
}
