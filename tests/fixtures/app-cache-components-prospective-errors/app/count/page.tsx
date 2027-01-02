let renders = 0;

// Control: a page that renders without errors is rendered once.
export default async function Page() {
  renders += 1;
  return <p id="renders">renders: {renders}</p>;
}
