import { NotFoundThrows } from "./_components/not-found-throws";

// The App Router not-found page, prerendered as the 404 document. Its render
// throws, and `next build` fails.
export default function NotFound(): React.ReactNode {
  return <NotFoundThrows />;
}
