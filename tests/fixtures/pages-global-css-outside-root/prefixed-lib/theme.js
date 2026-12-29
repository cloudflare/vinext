// Outside the `prefixed` project root, but its path starts with the root's:
// webpack tests the issuer against the root as a string condition, a path
// prefix, so it accepts this import of global CSS outside the root.
import "../shared/global.css";

export const theme = "outside-root-text";
