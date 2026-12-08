# Upstream issues

Every open issue of cloudflare/vinext (344 on 30/11/2026), with its status on this branch.

Statuses:

| Status           | Meaning                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `fixed`          | Fixed on this branch. Names the commits and the tests.                                                       |
| `fixed-upstream` | Already fixed by code in `main` (merged here). Names the commit or `file:line`.                              |
| `fixed-by-pr`    | Fixed by a community PR this branch integrated. See `community-prs.md`.                                      |
| `not-applicable` | The cause doesn't exist in vinext, the report is not a vinext bug, or it is a duplicate. Gives the evidence. |

Entries are added as each issue is closed.

## Entries

| Issue | Status        | Fix                                                                       | Notes                                                                                                                                                                                      |
| ----- | ------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #4948 | `fixed-by-pr` | #4960 (8abb13fc6)                                                         | final-response veto recorded while the body streams                                                                                                                                        |
| #4951 | `fixed-by-pr` | #4957 (948808605)                                                         | `formatDetection` date and url                                                                                                                                                             |
| #4950 | `fixed-by-pr` | #4964 (f8326831a, 754fda0a0, 799ac7095)                                   | metadata fields                                                                                                                                                                            |
| #4949 | `fixed-by-pr` | #4966 (719bf1ae7)                                                         | public/ `url()` under assetPrefix                                                                                                                                                          |
| #4968 | `fixed-by-pr` | #4969 (000e1246e)                                                         | `routeUrl` query                                                                                                                                                                           |
| #4955 | `fixed-by-pr` | #4967 (f39399121, b273989a2, 5dcfd9610)                                   | metadata route order                                                                                                                                                                       |
| #4952 | `fixed`       | cfc1b7d6c (AST read of next/font options); tests 233326094                | #4958's tests ported; see `community-prs.md`                                                                                                                                               |
| #4954 | `fixed-by-pr` | #4959 (0f9ef2faf, ec1dded04, 2f5552bfe); also 396af67d9 for `vinext init` | CommonJS config retry                                                                                                                                                                      |
| #4946 | `fixed-by-pr` | #4963 (4a9868478, 57db0ea6b)                                              | redirect status over middleware's                                                                                                                                                          |
| #4850 | `fixed-by-pr` | #4851 (0bd51cf3e, 6416f5621)                                              | barrel entry by `exports` order                                                                                                                                                            |
| #4733 | `fixed-by-pr` | #4736 adapted (113c9db58)                                                 | optimistic route retired after a rewrite                                                                                                                                                   |
| #4735 | `fixed-by-pr` | #4739 adapted (28ab7603e, b8e7e168a, 918f9f945, 1150c1b2d)                | late page CSS holds its boundary, not the shell                                                                                                                                            |
| #4947 | `fixed-by-pr` | #4961 (1fd78c68a … ac9865356)                                             | intercept's force-dynamic stays off the owner's direct loads                                                                                                                               |
| #4953 | `fixed-by-pr` | #4962, integrated in c7ea837c3                                            | transitionTypes reach the commit React animates                                                                                                                                            |
| #4956 | `fixed-by-pr` | #4965 adapted (ee2503b64 … f49b01123)                                     | unprovided root param fails generateStaticParams                                                                                                                                           |
| #4389 | `fixed`       | 9b57e4672                                                                 | Pages routes seeded on the Node server; shared `collectPrerenderedPagesEntries`; test `tests/seed-cache.test.ts` ("seeds prerendered Pages Router pages, redirects and notFound results")  |
| #562  | `fixed`       | 3bd41534f                                                                 | KV populated with the prerendered routes by `wrangler kv bulk put` on deploy; one entry builder (`createKvCacheEntryWrite`) for runtime and bulk; test `tests/kv-prerender-output.test.ts` |
