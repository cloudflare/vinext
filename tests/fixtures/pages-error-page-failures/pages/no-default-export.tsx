// The page exports getServerSideProps but no component, so the dev server
// answers with a 500.
export async function getServerSideProps() {
  return { props: {} };
}
