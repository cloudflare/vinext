// Turns on preview mode, so a test can send its cookies to a page.
export default function handler(_req, res) {
  res.setPreviewData({});
  res.status(200).end("preview enabled");
}
