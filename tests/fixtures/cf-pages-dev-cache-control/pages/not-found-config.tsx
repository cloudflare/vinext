// next.config sets a Cache-Control on this page, which its notFound result keeps.
export function getServerSideProps() {
  return { notFound: true };
}

export default function NotFoundConfig() {
  return null;
}
