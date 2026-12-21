import { defaultExport, namespaceExport, otherExport, someExport } from "../../../lib/reexports";
import { escapedModuleExport, localBinding } from "../../../lib/escaped-identifier/reexports";

export function GET() {
  return Response.json({
    namespaceExport,
    namedExportIsUndefined: someExport === undefined,
    otherExportIsUndefined: otherExport === undefined,
    defaultExportIsUndefined: defaultExport === undefined,
    escapedModuleExportIsUndefined: escapedModuleExport === undefined,
    localBinding,
  });
}
