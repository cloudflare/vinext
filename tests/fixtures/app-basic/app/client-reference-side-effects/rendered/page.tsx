import "../client-sideeffect-only";
import "../client-sideeffect-styles";
import { Component } from "../client-sideeffect-reexport";

export default function Page() {
  return (
    <div className="client-sideeffect-styled">
      Server
      <Component />
    </div>
  );
}
