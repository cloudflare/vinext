export default function GuideLayout({ children }: { children: React.ReactNode }) {
  return (
    <section>
      <h2 id="guide-header">Guides</h2>
      {children}
    </section>
  );
}
