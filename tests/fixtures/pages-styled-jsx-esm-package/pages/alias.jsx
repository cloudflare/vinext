// The package under another name, as an npm or pnpm alias
// (`"styled-jsx-esm-alias": "npm:precompiled-styled-jsx-esm@…"`) installs it.
import PackageStyled from "styled-jsx-esm-alias";

export default function Page() {
  return (
    <div>
      <PackageStyled />
    </div>
  );
}
