// The function stays in the bundle, unlike the source-maps pages' dead
// branch, but the page never calls it, so ../separate-file never loads.
export default function Page() {
  if ((globalThis as { __loadSeparateFile?: boolean }).__loadSeparateFile) {
    loadSeparateFile();
  }
  return <p id="uncalled">Hello Lazy Require</p>;
}

function loadSeparateFile() {
  require("../separate-file");
}
