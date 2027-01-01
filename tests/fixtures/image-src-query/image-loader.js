// The images.loaderFile one test configures.
export default function imageLoader({ src, width }) {
  return `${src}&w=${width}`;
}
