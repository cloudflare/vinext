import { Suspense } from "react";
import { getPrivateBoundaryMarker } from "./cached";

async function PrivateValue() {
  return <p id="value">{await getPrivateBoundaryMarker()}</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <PrivateValue />
    </Suspense>
  );
}
