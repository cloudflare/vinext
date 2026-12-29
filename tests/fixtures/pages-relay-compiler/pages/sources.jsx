import { libQuery } from "relay-transpiled-lib";
import { mdxQuery } from "../queries/mdxQuery.mdx";

// `libQuery` comes from a package in `transpilePackages`, and `mdxQuery` from
// an MDX module. Both are generated artifacts once `compiler.relay` has
// replaced their `graphql` tagged templates.
export default function Sources() {
  return (
    <ul>
      <li id="transpiled">{libQuery.params.name}</li>
      <li id="mdx">{mdxQuery.params.name}</li>
    </ul>
  );
}
