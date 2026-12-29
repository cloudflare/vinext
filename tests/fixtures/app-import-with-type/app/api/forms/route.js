// Re-exports carry the attribute too.
import reexportedText, {
  bytes as reexportedBytes,
  asserted as reexportedAssertedText,
} from "./reexport.js";
import extensionlessText from "./extensionless";
// The legacy `assert` keyword works the same.
import assertedBytes from "../data.bin" assert { type: "bytes" };
// Comments may sit anywhere in the attribute clause.
import commentedText from "../data.txt" with /* attributes */ { /* } */ type /* : */: "text" };
// The parser cooks escapes in the attribute's value.
import escapedText from "../data.txt" with { type: "te\x78t" };
// A string attribute before `type` may hold a brace.
import afterStringAttributeText from "../data.txt" with { note: "}", type: "text" };
// The module keeps the request's query: two queries, two modules.
import queryOneBytes from "../data.bin?one" with { type: "bytes" };
import queryTwoBytes from "../data.bin?two" with { type: "bytes" };

export async function GET() {
  // Turbopack ignores import attributes on dynamic import(): the module is
  // loaded as JavaScript.
  const { default: dynamicText } = await import("./dynamic.js", { with: { type: "text" } });
  return Response.json({
    reexportedText,
    reexportedBytes: {
      instanceofUint8Array: reexportedBytes instanceof Uint8Array,
      content: new TextDecoder().decode(reexportedBytes),
    },
    reexportedAssertedText,
    extensionlessText,
    assertedBytes: {
      instanceofUint8Array: assertedBytes instanceof Uint8Array,
      content: new TextDecoder().decode(assertedBytes),
    },
    commentedText,
    escapedText,
    afterStringAttributeText,
    queryBytes: {
      content: new TextDecoder().decode(queryOneBytes),
      distinctModules: queryOneBytes !== queryTwoBytes,
    },
    dynamicText,
  });
}
