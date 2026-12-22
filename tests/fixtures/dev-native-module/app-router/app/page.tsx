export default function Page() {
  return (
    <>
      <p id="index">index page</p>
      <p id="props">{JSON.stringify({ index: true })}</p>
    </>
  );
}
