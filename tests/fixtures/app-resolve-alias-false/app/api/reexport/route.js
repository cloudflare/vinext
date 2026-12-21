import { defaultExport, namespaceExport, otherExport, someExport } from "../../../lib/reexports";
import { localReexport } from "../../../lib/local-reexport";

export function GET() {
  return Response.json({
    namespaceExport,
    namedExportIsUndefined: someExport === undefined,
    otherExportIsUndefined: otherExport === undefined,
    defaultExportIsUndefined: defaultExport === undefined,
    localReexportIsUndefined: localReexport === undefined,
  });
}
