import { conditionWithEscape, loadWithEscape } from "../../escaped-identifier/require-escaped.js";
import { conditionWithClassField, loadWithClassField } from "../../require-forms/class-field.js";
import { conditionWithComment, loadWithComment } from "../../require-forms/commented.js";
import {
  conditionWithDynamicNeighbour,
  loadDynamic,
} from "../../require-forms/dynamic-neighbour.js";
import { loadDynamicEqualCount } from "../../require-forms/dynamic-equal-count.js";
import {
  conditionWithOptionalCall,
  loadWithOptionalCall,
  sideEffectWithOptionalCall,
} from "../../require-forms/optional.js";

// The other spellings and places of a require() call that vite-plugin-commonjs
// hoists. The calls the page never makes leave app/separate-file unloaded,
// and the ones it makes load `#condition` under the `require` condition.
export default function Page() {
  if ((globalThis as { __loadSeparateFile?: boolean }).__loadSeparateFile) {
    loadWithComment();
    loadWithEscape();
    loadWithOptionalCall();
    loadWithClassField();
  }
  const conditions = [
    conditionWithComment(),
    conditionWithEscape(),
    conditionWithOptionalCall(),
    conditionWithClassField(),
  ];
  return (
    <>
      <p id="forms">{conditions.join(",")}</p>
      <p id="optional-relative">{sideEffectWithOptionalCall()}</p>
      <p id="dynamic-neighbour">
        {`${loadDynamic("__vn000.js").value},${conditionWithDynamicNeighbour()}`}
      </p>
      <p id="dynamic-equal-count">{loadDynamicEqualCount("__vn000.js").value}</p>
    </>
  );
}
