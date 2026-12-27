// Not part of the Pages app: a second entry of the client build, which a
// test plugin emits as a chunk. No Pages module imports it, so the css-global
// check leaves its global CSS alone.
import "./styles/global.scss";

export const entry = "auxiliary";
