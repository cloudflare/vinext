// `./token-defaults` also exports `Token` and `Accent`. The explicit exports
// below win over `export *`, as in any ES module.
export * from "./token-defaults";

namespace Palette {
  export const primary = "teal";
  export const secondary = "coral";
}

// TypeScript emits `export var Token = Palette.primary`.
export import Token = Palette.primary;

// TypeScript emits `var Accent = Palette.secondary`.
import Accent = Palette.secondary;
export { Accent };
