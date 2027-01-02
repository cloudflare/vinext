# @cloudflare/workers-response-store

## 1.2.2

### Performance

- **Workers Response Store:** leave large invalidate() and purge() R2 rewrites to the metadata alarm (#5218)

## 1.2.1

### Bug Fixes

#### Response Store

- back off and retry same-key R2 writes (#4872)
- answer RPC mutations with a copy of the result (#4871)
- answer a revalidation that loses its claim with the committed entry instead of throwing (#4870)

### Contributors

- @james-elicx

## 1.2.0

### Features

- **Response Store:** opt-in purgeBatchWindow to batch edge purges (#4674)

### Bug Fixes

- **Response Store:** resend only refused edge requests (#4691)

### Performance

#### Response Store

- drop a fill of a miss another fill already replaced (#4641)
- skip the edge purge when a put replaces a tombstone whose edge purge completed (#4640)
- skip the edge purge when a put replaces a stale entry with a revalidator (#4639)

### Contributors

- @james-elicx

## 1.1.5

### Bug Fixes

- **Response Store:** mark pre-upgrade entries instead of rewriting them in migration 9 (#4478)

### Contributors

- @james-elicx

## 1.1.4

Read the [Vinext 1.4 release post](https://vinext.dev/blog/vinext-1-4) for the highlights.

### Bug Fixes

- **Cache:** date "use cache" entries from when their generation started, like Next.js (#4348)
- **Response Store:** refreshes overtaken by invalidate(), purge() or revalidatePath() land like Next.js, without the R2 head (#4323)
- **Response Store:** drop concurrent refreshes of a revision another write already replaced (#4307)

### Contributors

- @james-elicx

## 1.1.3

### Bug Fixes

- **Cloudflare:** stop non-replayable Response Store data refreshes from spending edge purges (#4259)

### Contributors

- @james-elicx

## 1.1.2

Read the [Vinext 1.3 release post](https://vinext.dev/blog/vinext-1-3) for the highlights.

### Bug Fixes

- **Cloudflare:** keep the request that starts isolate-shared work alive until it settles (#4024)

### Contributors

- @james-elicx

## 1.1.1

Read the [Vinext 1.2 release post](https://vinext.dev/blog/vinext-1-2) for the highlights.

### Bug Fixes

- **Cloudflare:** keep Workers Cache off Worker-wide in every generated config (#3820)

### Contributors

- @james-elicx

## 1.1.0

### Features

- **Response Store:** mark tag invalidations stale instead of regenerating them (#3712)
- **Cloudflare:** soft-invalidate Workers Cache for stale-while-revalidate invalidations (#3707)

### Bug Fixes

- **Response Store:** let writers opt hard-expired reads into a miss (#3696)

### Performance

- **Response Store:** match invalidated entries with one query (#3721)

### Contributors

- @james-elicx

## 1.0.1

### Bug Fixes

- **Response Store:** await conditional cache revalidation (#3578)
- **Workers Response Store:** tolerate rejected edge purges (#3534)

### Contributors

- @james-elicx

## 1.0.0

## 0.1.0-beta.2

### Features

- **Response Store:** expose metadata location hints (#3383)

### Bug Fixes

- **Response Store:** retain unaccepted edge purges (#3366)
- **Response Store:** avoid redundant broad purge (#3360)

### Performance

#### Response Store

- project refresh candidates (#3389)
- index tombstone sequences (#3387)
- index path-prefix selection (#3386)
- bound manual refresh concurrency (#3371)
- scope purge work to snapshot (#3372)
- skip first-write edge purges (#3374)
- bound tombstone cleanup work (#3384)
- index cache tag lookups (#3359)

### Contributors

- @james-elicx

## 0.1.0-beta.1

### Features

- **Response Store:** read response metadata from R2 (#3339)
- **Response Store:** support for sharded durable objects (#3301)

### Bug Fixes

- **Response Store:** index orphan cleanup lookups (#3303)

### Performance

- **Response Store:** coalesce binding metadata misses (#3304)

### Contributors

- @james-elicx

## 0.1.0-beta.0

### Features

#### Cache

- support self-contained response store (#3246)
- lazily resolve response store tag expirations (#3203)
- add Workers Response Store POC (#3192)

#### Misc

- **Cloudflare:** scaffold Response Store Wrangler config (#3249)

### Bug Fixes

- **Cloudflare:** declare response store durable object export (#3262)

### Performance

- **Cache:** reduce response store Durable Object load (#3213)

### Contributors

- @james-elicx
