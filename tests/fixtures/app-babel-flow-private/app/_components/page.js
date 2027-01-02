// @flow
// Named like a page, but in a private folder: route discovery leaves it out,
// so its Babel-only syntax (an exact object type) is Babel's to compile.
type Props = {| text: string |};

export default function Greeting({ text }: Props) {
  return <div id="text">{text}</div>;
}
