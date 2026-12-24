export function getServerSideProps() {
  return { notFound: true };
}

export default function GsspNotFound() {
  return <div id="route">gssp</div>;
}
