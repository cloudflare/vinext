import { url as encodedUrl } from "../lib/import-meta with space";

export default function ImportMetaPage() {
  const data = {
    url: import.meta.url,
    encodedUrl,
  };

  return <div id="test-data">{JSON.stringify(data)}</div>;
}
