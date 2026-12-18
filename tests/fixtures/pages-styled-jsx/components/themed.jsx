export default function Themed({ color }) {
  return (
    <section>
      <style jsx>{`
        section {
          color: ${color};
        }
      `}</style>
      themed
    </section>
  );
}
