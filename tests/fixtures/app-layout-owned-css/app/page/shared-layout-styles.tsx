import "../../src/components/shared-dynamic-component";
import CrossRouteComponent from "../../src/components/cross-route-component";
import HybridSharedComponent from "../../src/components/hybrid-shared-component";

export default function SharedLayoutStyles() {
  return (
    <>
      <CrossRouteComponent />
      <HybridSharedComponent />
    </>
  );
}
