export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>
        <div id="layout">layout</div>
        {children}
      </body>
    </html>
  );
}
