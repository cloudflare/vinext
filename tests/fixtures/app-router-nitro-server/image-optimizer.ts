// The image optimizer vite.config.ts configures. It sends the image back
// unchanged, with the transform it was asked for in a header, so a test can
// see that it ran.
export default function createImageOptimizer() {
  return {
    async transformImage(
      body: ReadableStream,
      options: { width: number; format: string; quality: number },
    ): Promise<Response> {
      return new Response(body, {
        headers: {
          "Content-Type": "image/png",
          "X-Test-Image-Optimizer": `w=${options.width};q=${options.quality}`,
        },
      });
    },
  };
}
