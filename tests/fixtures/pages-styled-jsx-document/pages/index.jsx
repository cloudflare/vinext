export default function Page() {
  return (
    <div>
      <style jsx>{`
        p {
          color: red;
        }
      `}</style>
      <p>document styles</p>
    </div>
  );
}

export function getServerSideProps() {
  return { props: {} };
}
