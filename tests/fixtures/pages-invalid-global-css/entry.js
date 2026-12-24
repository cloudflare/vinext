// Not part of the Pages app: the entry of a targeted or library build of the
// same project, a chunk a plugin emits beside the Pages entry, or a module no
// Pages module imports, which the css-global check leaves alone.
import "./styles/global.scss";

export const entry = "targeted-build";
