export async function getStaticProps({ locale }) {
  return { props: { locale }, revalidate: 3600 };
}

export default function Home({ locale }) {
  return <p>ROOT lang={locale}</p>;
}
