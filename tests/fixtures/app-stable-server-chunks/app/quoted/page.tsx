// Strings that read like the build-values import and its reads.
const quoted = [
  'import { __vinext_build_values as __vinextBuildValues } from "./__vinext_build_values.js"',
  "import.meta.__vinextBuildValues",
];

export default function Quoted() {
  return <main>{`build:${process.env.__VINEXT_BUILD_ID}:${quoted.length}`}</main>;
}
