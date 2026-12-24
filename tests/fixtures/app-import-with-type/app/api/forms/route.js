// Re-exports carry the attribute too.
import reexportedText, { bytes as reexportedBytes } from "./reexport.js";
import extensionlessText from "./extensionless";
import dotfileText from "./.dotfile";
// Comments may sit anywhere in the attribute clause.
import commentedText from "../data.txt" with /* attributes */ { /* } */ type /* : */: "text" };
// The parser cooks escapes in the attribute's value.
import escapedText from "../data.txt" with { type: "te\x78t" };
// A string attribute before `type` may hold a brace.
import afterStringAttributeText from "../data.txt" with { note: "}", type: "text" };
// Turbopack reads a data URI as a source, and the attribute applies to it.
import dataUriText from "data:text/plain,hello%20world%0A" with { type: "text" };
// The data URI's own query is its payload, even when it looks like vinext's.
import dataUriQueryText from "data:text/plain,hello?vinext-import-type=bytes" with { type: "text" };
// All of it after the comma is data, `#` included.
import dataUriFragmentText from "data:text/plain,hello#world" with { type: "text" };
// Decoded as Turbopack does: the data as is, a `%` that starts no escape
// kept, and concatenated padded base64 blocks.
import dataUriSpaceText from "data:text/plain,hello " with { type: "text" };
import dataUriPercentText from "data:text/plain,100%" with { type: "text" };
import dataUriBase64Text from "data:text/plain;base64,Zg==bw==" with { type: "text" };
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
    extensionlessText,
    dotfileText,
    commentedText,
    escapedText,
    afterStringAttributeText,
    dataUriText,
    dataUriQueryText,
    dataUriFragmentText,
    dataUriSpaceText,
    dataUriPercentText,
    dataUriBase64Text,
    queryBytes: {
      content: new TextDecoder().decode(queryOneBytes),
      distinctModules: queryOneBytes !== queryTwoBytes,
    },
    dynamicText,
  });
}
