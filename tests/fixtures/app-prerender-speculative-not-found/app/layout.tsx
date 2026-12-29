import { getSentinelValue } from "./getSentinelValue";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>{children}</main>
        <div id="layout">{getSentinelValue()}</div>
      </body>
    </html>
  );
}
