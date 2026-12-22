// A source-phase import of 'some-lib', aliased to `false` in next.config.mjs.
// No route imports it: the test only checks the module still transforms with
// the source phase kept.
import source someLibSource from "some-lib";

export { someLibSource };
