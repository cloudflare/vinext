// The test installs cold-client-pkg into node_modules as a real directory, so
// the RSC environment reaches this "use client" module through a bare
// specifier and the browser gets a client-package-proxy for it.
import { Widget } from "cold-client-pkg";

export default function Page() {
  return <Widget />;
}
