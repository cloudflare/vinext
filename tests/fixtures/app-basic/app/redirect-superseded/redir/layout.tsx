export default function RedirectSupersededRedirLayout({ children }: { children: React.ReactNode }) {
  return (
    <section>
      <p id="redir-layout">Redir layout</p>
      {children}
    </section>
  );
}
