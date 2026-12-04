// The shell waits for this page, so React lists the shell's stylesheets in its
// early Link header.
export default async function Slow() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  return <p data-testid="slow">slow</p>;
}
