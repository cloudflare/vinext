import { renderToReadableStream } from "react-dom/server.edge";

function Email({ name }: { name: string }) {
  return (
    <html>
      <body>
        <h1>Welcome, {name}</h1>
      </body>
    </html>
  );
}

// What @react-email/render does: render a React tree to an HTML string.
export async function renderEmail(name: string): Promise<string> {
  const stream = await renderToReadableStream(<Email name={name} />);
  await stream.allReady;
  return new Response(stream).text();
}
