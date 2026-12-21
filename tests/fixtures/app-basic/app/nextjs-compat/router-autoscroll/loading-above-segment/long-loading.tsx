export function LongLoading({ id }: { id: string }) {
  return (
    <>
      <div id={id}>Loading component</div>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={index}>Loading {index}...</div>
      ))}
    </>
  );
}
