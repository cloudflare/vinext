// Lists a module only in import.meta.hot.accept(): the page never imports it.
if (import.meta.hot) {
  import.meta.hot.accept("../lib/accepted.js", () => {});
}

export default function AcceptModule() {
  return <div>Accept module</div>;
}
