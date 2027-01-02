// A linked CommonJS package outside the app root require()s a package whose
// exports map's `require` target has no extension, so Node (and next dev)
// selects that target.
import addon from "linked-extensionless-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  const props = { loadedFromPackage: addon.LOADED_FROM_PACKAGE };
  return <p id="props">{JSON.stringify(props)}</p>;
}
