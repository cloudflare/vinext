// A CommonJS dependency require()s a package that a `pre` resolveId plugin
// resolves to a module of its own: the plugin's resolution stands.
import addon from "plugin-resolved-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  const props = { loadedFromPackage: addon.LOADED_FROM_PACKAGE };
  return <p id="props">{JSON.stringify(props)}</p>;
}
