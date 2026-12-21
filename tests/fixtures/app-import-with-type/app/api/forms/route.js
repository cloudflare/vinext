// Re-exports and dynamic import() carry the attribute too.
import reexportedText, { bytes as reexportedBytes } from "./reexport.js";
import extensionlessText from "./extensionless";
// Comments may sit anywhere in the attribute clause.
import commentedText from "../data.txt" with /* attributes */ { /* } */ type /* : */: "text" };

export async function GET() {
  const { default: dynamicText } = await import("../some.js", { with: { type: "text" } });
  const { default: dynamicBytes } = await import("../data.bin", { with: { type: "bytes" } });
  return Response.json({
    reexportedText,
    reexportedBytes: {
      instanceofUint8Array: reexportedBytes instanceof Uint8Array,
      content: new TextDecoder().decode(reexportedBytes),
    },
    dynamicText,
    extensionlessText,
    commentedText,
    dynamicBytes: {
      instanceofUint8Array: dynamicBytes instanceof Uint8Array,
      content: new TextDecoder().decode(dynamicBytes),
    },
  });
}
