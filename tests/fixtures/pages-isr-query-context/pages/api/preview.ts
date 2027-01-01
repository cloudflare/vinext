// Turns on Pages preview (draft) mode, which bypasses the stored /500 document.
export default function handler(
  _req: unknown,
  res: { setPreviewData(data: object): void; status(code: number): { end(body: string): void } },
) {
  res.setPreviewData({});
  res.status(200).end("preview enabled");
}
