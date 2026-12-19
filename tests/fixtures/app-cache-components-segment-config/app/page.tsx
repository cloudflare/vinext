import { dynamic, revalidate } from "./_lib/segment-defaults";

export default function HomePage() {
  return (
    <h1>
      Home {dynamic} {revalidate}
    </h1>
  );
}
