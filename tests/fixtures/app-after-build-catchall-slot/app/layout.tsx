export default function RootLayout({
  children,
  slot,
}: {
  children: React.ReactNode;
  slot: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        {children}
        {slot}
      </body>
    </html>
  );
}
