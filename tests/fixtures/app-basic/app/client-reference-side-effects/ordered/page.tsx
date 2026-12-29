import { OrderedComponent } from "../ordered-client";
import "../ordered-sideeffect-styles";

export default function Page() {
  return (
    <div className="client-sideeffect-ordered">
      Server
      <OrderedComponent />
    </div>
  );
}
