if (import.meta.hot) {
  import.meta.hot.accept("../styles/global.css", () => {});
}

export default function Home() {
  return <div>Home</div>;
}
