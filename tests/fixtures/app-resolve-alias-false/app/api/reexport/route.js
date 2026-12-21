import { defaultExport, namespaceExport, someExport } from "../../../lib/reexports";

export function GET() {
  return Response.json({
    namespaceExport,
    namedExportIsUndefined: someExport === undefined,
    defaultExportIsUndefined: defaultExport === undefined,
  });
}
