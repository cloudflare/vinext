// The require() runs while the page renders, and resolves under the
// `require` condition, as Node's require() does.
export default function Page() {
  return <p id="condition">{loadCondition()}</p>;
}

function loadCondition(): string {
  return require("#condition").condition;
}
