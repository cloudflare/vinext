import value, { named } from "cjs-interop-package";

export default function Page() {
  return (
    <p>
      App {value}+{named}
    </p>
  );
}
