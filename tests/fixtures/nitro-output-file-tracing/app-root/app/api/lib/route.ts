import fs from "node:fs";
import { join } from "pathslash";

export const dynamic = "force-dynamic";

// Like @typescript/vfs under twoslash: the files are only read with fs at
// runtime, so no module trace can find them.
export function GET() {
  return Response.json({
    hasPackageFile: fs.existsSync(join(process.cwd(), "node_modules/pathslash/README.md")),
    hasProjectFile: fs.existsSync(join(process.cwd(), "data/content.txt")),
  });
}
