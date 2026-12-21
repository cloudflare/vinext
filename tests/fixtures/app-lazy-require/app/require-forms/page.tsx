import { conditionWithEscape, loadWithEscape } from "../../escaped-identifier/require-escaped.js";
import { conditionWithComment, loadWithComment } from "../../require-forms/commented.js";
import { conditionWithOptionalCall, loadWithOptionalCall } from "../../require-forms/optional.js";

// The other spellings of a require() call that vite-plugin-commonjs hoists.
// The calls the page never makes leave app/separate-file unloaded, and the
// ones it makes load `#condition` under the `require` condition.
export default function Page() {
  if ((globalThis as { __loadSeparateFile?: boolean }).__loadSeparateFile) {
    loadWithComment();
    loadWithEscape();
    loadWithOptionalCall();
  }
  const conditions = [conditionWithComment(), conditionWithEscape(), conditionWithOptionalCall()];
  return <p id="forms">{conditions.join(",")}</p>;
}
