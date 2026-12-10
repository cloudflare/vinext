"use client";

import { useState } from "react";
import Image, { type ImageLoader } from "next/image";

const relativeLoaderA: ImageLoader = ({ src, width, quality }) =>
  `${src}?w=${width}&q=${quality ?? 75}`;

const relativeLoaderB: ImageLoader = ({ src, width, quality }) =>
  `${src}?v=2&w=${width}&q=${quality ?? 75}`;

export default function ImagePreloadSizesPage() {
  const [sizes, setSizes] = useState("100vw");
  const [src, setSrc] = useState("/image-fill-sizes-100vw.png");
  const [quality, setQuality] = useState(75);
  const [loaderMode, setLoaderMode] = useState<"default" | "relativeA" | "relativeB">("default");

  const loader =
    loaderMode === "relativeA"
      ? relativeLoaderA
      : loaderMode === "relativeB"
        ? relativeLoaderB
        : undefined;

  return (
    <main>
      <h1>Image Preload Sizes</h1>
      <Image
        id="preload-img"
        alt="preload sizes test"
        src={loader ? "/image-fill-sizes-100vw.png" : src}
        width={1000}
        height={500}
        sizes={sizes}
        quality={quality}
        loader={loader}
        preload
      />
      <div>
        <button id="shrink-sizes" type="button" onClick={() => setSizes("33vw")}>
          Shrink sizes
        </button>
        <button id="change-quality" type="button" onClick={() => setQuality(50)}>
          Change quality
        </button>
        <button id="change-src" type="button" onClick={() => setSrc("/get-image-props-dark.png")}>
          Change src
        </button>
        <button
          id="use-relative-loader"
          type="button"
          onClick={() => {
            setSizes("100vw");
            setLoaderMode("relativeA");
          }}
        >
          Use relative loader
        </button>
        <button
          id="switch-relative-loader"
          type="button"
          onClick={() => setLoaderMode("relativeB")}
        >
          Switch relative loader
        </button>
      </div>
    </main>
  );
}
