import { styled } from "../lib/style-sheet";

const ErrorBox = styled("styled-error", ".styled-error{color:crimson}");

function ErrorPage({ statusCode }: { statusCode?: number }) {
  return <ErrorBox>Error page: {statusCode}</ErrorBox>;
}

ErrorPage.getInitialProps = ({
  res,
  err,
}: {
  res?: { statusCode: number };
  err?: { statusCode?: number };
}) => ({
  statusCode: res?.statusCode ?? err?.statusCode ?? 404,
});

export default ErrorPage;
