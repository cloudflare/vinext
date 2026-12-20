import useMedia from "fake-use-media";
import * as useMediaNamespace from "fake-use-media";
import namedOnly from "fake-named-only";
import { SidebarProvider } from "./sidebar-provider";

export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <main>
      <p id="server">server default import: {typeof useMedia}</p>
      <p id="server-namespace">server namespace default: {typeof useMediaNamespace.default}</p>
      <p id="server-named-only">server named-only default: {namedOnly.namedValue}</p>
      <SidebarProvider />
    </main>
  );
}
