// Re-exports and dynamic import() carry the attribute too.
import reexportedText, { bytes as reexportedBytes } from "./reexport.js";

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
    dynamicBytes: {
      instanceofUint8Array: dynamicBytes instanceof Uint8Array,
      content: new TextDecoder().decode(dynamicBytes),
    },
  });
}
