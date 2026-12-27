import type { GetStaticPaths, GetStaticProps } from "next";

type Props = { locale: string };

export const getStaticPaths: GetStaticPaths = () => ({
  paths: [{ params: { locale: "en" } }, { params: { locale: "nl" } }],
  fallback: false,
});

export const getStaticProps: GetStaticProps<Props> = ({ params }) => ({
  props: { locale: String(params?.locale) },
});

export default function Page({ locale }: Props) {
  return <p>about: {locale}</p>;
}
