// 'some-lib' is aliased to `false` in next.config.mjs. A local export of an
// imported binding re-exports `undefined`.
import { someExport } from "some-lib";

export { someExport as localReexport };
