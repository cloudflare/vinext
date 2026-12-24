import "../styles/global.css";

export async function getServerSideProps() {
  return { props: {} };
}

export default function Invalid() {
  return <div className="red-text">This text should be red.</div>;
}
