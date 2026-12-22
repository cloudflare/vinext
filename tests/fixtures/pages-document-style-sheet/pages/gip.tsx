import { styled } from "../lib/style-sheet";

const Box = styled("styled-gip", ".styled-gip{color:teal}");

function GipPage({ greeting }: { greeting: string }) {
  return (
    <Box>
      <span id="gip-greeting">{greeting}</span>
    </Box>
  );
}

GipPage.getInitialProps = async () => ({ greeting: "hello from getInitialProps" });

export default GipPage;
