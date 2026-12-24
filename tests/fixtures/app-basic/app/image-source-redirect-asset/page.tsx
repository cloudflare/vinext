import heart from "../../public/heart.png";

// Emits heart.png as a build asset under _next/static/media, which an image
// source redirects to. Coverage: tests/app-router-production-server.test.ts
export default function ImageSourceRedirectAssetPage() {
  return <img alt="" src={heart.src} width={heart.width} height={heart.height} />;
}
