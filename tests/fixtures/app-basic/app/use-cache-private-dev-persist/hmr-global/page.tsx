import { Suspense } from "react";
import { getPrivateMarker } from "./cached";

async function PrivateValue() {
  return <p id="value">{await getPrivateMarker()}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <PrivateValue />
    </Suspense>
  );
}
