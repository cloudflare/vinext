import value, { named } from "cjs-interop-package";

export default function Page() {
  return (
    <p>
      Pages {value}+{named}
    </p>
  );
}
