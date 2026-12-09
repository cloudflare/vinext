// A server entry nested below its output root, as a host-named RSC entry
// resolved from the server manifest is. The leaf sits at the output root.
import { __vinext_build_values as values } from "../__vinext_build_values.js";

// Captured when the entry is evaluated, as the generated entries' exports are.
export const buildId = values.__VINEXT_BUILD_ID;

export function readBuildId() {
  return values.__VINEXT_BUILD_ID;
}
