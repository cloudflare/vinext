import { BeforeComponent } from "../between-before";
import "../between-sideeffect-styles";
import { AfterComponent } from "../between-after";

// The component imported last renders first, so its Flight row comes first:
// the stylesheets still apply in import order.
export default function Page() {
  return (
    <div className="client-sideeffect-between">
      Server
      <AfterComponent />
      <BeforeComponent />
    </div>
  );
}
