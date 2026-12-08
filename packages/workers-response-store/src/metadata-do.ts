import { DurableObject } from "cloudflare:workers";

import type {
  CandidateMetadata,
  PurgedEntry,
  RefreshCandidate,
  ResponseStoreInvalidateOptions,
  ResponseStoreRefreshOptions,
  ResponseStorePurgeOptions,
  SerializableValue,
  StoredEntry,
} from "./binding";
import type { RetainedWindow } from "./cache-policy";
import {
  MAX_R2_CAS_ATTEMPTS,
  isRetryableR2Error,
  mapSettledWithR2Concurrency,
  waitBeforeR2Retry,
} from "./r2-concurrency";

type RevalidationClaim = {
  claimId: string;
  entry: StoredEntry;
  objectKey: string;
  revision: number;
};

type PublicationResult = {
  edgePurgeRequired: boolean;
  entry: StoredEntry | null;
  published: boolean;
  /**
   * Published stale, or expired: generated before an invalidation, or with no fresh window
   * left by this transaction's clock.
   */
  publishedStale?: true;
};

type WriteReservation = {
  objectKey: string;
  r2ObjectAbsent: boolean;
  revision: number;
};

type RegenerationReservation = {
  entry: StoredEntry;
  reservation?: WriteReservation;
  /**
   * The entry's R2 rewrite is still queued: R2 holds the revision this source revision's body
   * was rewritten from, under older freshness. The entry is servable from that body with the
   * metadata's freshness, so nothing is reserved.
   */
  pendingRewriteSource?: number;
};

export type PurgeReservation = {
  backingStoreUpdated: boolean;
  /** The alarm sends the queued edge work at the requested flush time, not the caller. */
  edgeFlushScheduled?: true;
  pendingTombstones: number;
  tombstoneSequence: number;
};

/** The revision a refresh read stale, and the expiration of the soft tags that read saw. */
export type RefreshedRevision = {
  revision: number;
  tags?: string[];
  tagExpiration?: number;
};

/** A backlog's flush runs send only edge work queued before its first run started. */
type EdgeFlushBacklog = {
  queuedThrough: number;
  /** The earliest flush that work queued during the backlog scheduled. */
  flushAt?: number;
};

type TombstoneFlush = { state: "none" | "queued" | "backlog"; flushAt?: number };

export type TombstoneDrainResult = {
  cursor?: string;
  /** The alarm sends the purged entries' edge purges at the requested flush time. */
  edgeFlushScheduled?: true;
  failures: string[];
  pending: PurgedEntry[];
  purged: PurgedEntry[];
};

type R2TombstoneEdgePurger = {
  purgeR2TombstoneEdges(entries: PurgedEntry[]): Promise<PurgedEntry[]>;
};

export type CacheMetadataStub = DurableObjectStub & {
  reserveWrite(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    createdAt: number,
  ): Promise<WriteReservation>;
  replaceFailedWrite(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    failedObjectKey: string,
    fenceTags: string[],
    createdAt: number,
  ): Promise<WriteReservation | null>;
  reserveRegeneration(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    createdAt: number,
    expectedActiveRevision?: number,
    expectedLatestRevision?: number,
    observedRevision?: number,
  ): Promise<RegenerationReservation | null>;
  claimRevalidation(
    keyHash: string,
    activeRevision: number,
    cacheKey: string,
    objectKeyPrefix: string,
    now: number,
    leaseMs: number,
  ): Promise<RevalidationClaim | null>;
  trackPendingObject(objectKey: string, createdAt: number): Promise<void>;
  trackPendingObjects(objectKeys: string[], createdAt: number): Promise<void>;
  releaseWrite(keyHash: string, objectKey: string, claimId?: string): Promise<void>;
  retainFailedRegeneration(
    keyHash: string,
    sourceRevision: number,
    revision: number,
    reservationObjectKey: string,
    window: RetainedWindow,
    claimId?: string,
  ): Promise<boolean>;
  finishPendingObjects(objectKeys: string[]): Promise<void>;
  listExpiredPendingObjects(cutoff: number, limit: number): Promise<string[]>;
  sweepExpiredPendingObjects(cutoff?: number): Promise<number>;
  publish(
    keyHash: string,
    revision: number,
    metadata: CandidateMetadata,
    claimId?: string,
    reservationObjectKey?: string,
    replaces?: RefreshedRevision,
  ): Promise<PublicationResult>;
  invalidatePublishedRevision(
    keyHash: string,
    revision: number,
    edgeFlushAt?: number,
  ): Promise<TombstoneDrainResult>;
  queueEdgePurge(keyHash: string, revision: number, edgeFlushAt: number): Promise<boolean>;
  getEntry(keyHash: string): Promise<StoredEntry | null>;
  getTagExpiration(tags: string[]): Promise<number>;
  findRefreshCandidates(options: ResponseStoreRefreshOptions): Promise<StoredEntry[]>;
  findRefreshCandidates(
    options: ResponseStoreRefreshOptions,
    projection: "reservation",
  ): Promise<RefreshCandidate[]>;
  purgeMatching(
    options: ResponseStorePurgeOptions,
    invalidatedAt?: number,
    edgeFlushAt?: number,
  ): Promise<PurgeReservation>;
  invalidateMatching(
    options: Pick<ResponseStoreInvalidateOptions, "tags" | "pathPrefixes">,
    invalidatedAt: number,
    expiresAt?: number,
    edgeFlushAt?: number,
  ): Promise<PurgeReservation>;
  drainPendingTombstones(
    limit: number,
    keyHash?: string,
    afterKeyHash?: string,
    tombstoneSequence?: number,
  ): Promise<TombstoneDrainResult>;
  retryPendingTombstones(): Promise<boolean>;
  listPendingEdgePurges(limit: number, tombstoneSequence?: number): Promise<PurgedEntry[]>;
  markTombstonesEdgePurged(entries: PurgedEntry[]): Promise<void>;
  markTombstonesEdgePurgedThrough(tombstoneSequence: number): Promise<void>;
  inspect(): Promise<StoredEntry[]>;
};

type EntryRow = Record<string, SqlStorageValue> & {
  key_hash: string;
  cache_key: string;
  active_revision: number | null;
  latest_revision: number;
  object_key: string | null;
  claim_active_revision?: number | null;
  claim_expires_at?: number | null;
  claim_id?: string | null;
  claim_revision?: number | null;
  current_invalidation_sequence?: number;
  pending_invalidation_sequence?: number | null;
  pending_publishable?: number | null;
  status_text: string | null;
  response_headers: string | null;
  fresh_until: number | null;
  swr_until: number | null;
  revalidator_id: string | null;
  revalidator_args: string | null;
  expiry_behavior: string | null;
  cache_tags: string | null;
  tombstoned: number;
  replaced_revision: number | null;
  invalidated_revision: number | null;
};

type PurgeEntryRow = Pick<EntryRow, "key_hash" | "cache_key" | "latest_revision" | "object_key">;

type RefreshCandidateRow = Pick<EntryRow, "key_hash" | "cache_key" | "latest_revision"> & {
  active_revision: number;
  fresh_until: number;
  has_revalidator: number;
  object_key: string;
  swr_until: number;
};

/** A matching row, refreshable when it has an active response to refresh. */
type InvalidateCandidateRow = Omit<RefreshCandidateRow, "active_revision"> & {
  active_revision: number | null;
  refreshable: number;
};

// Rows whose active response can be refreshed or soft-invalidated.
const REFRESHABLE_ENTRY = `tombstoned = 0 AND active_revision IS NOT NULL
  AND object_key IS NOT NULL AND response_headers IS NOT NULL
  AND fresh_until IS NOT NULL AND swr_until IS NOT NULL`;

// Invalidations before schema 9 weren't recorded, so an entry from before it counts the revision
// active at the upgrade as one. Rewriting every entry would make the migration scale with the
// table, so they're marked by the column's default instead, and publish() resolves the mark from
// the active revision it replaces. Until then the entry has no replaced revision to compare it to.
// The mark is newer than any revision, so code from before it, after a rollback, never drops a
// refresh over a marked entry. Upgraded stores keep the default, so inserts into entries name the
// column; older code that doesn't marks its new entries too, which at worst lets a duplicate
// refresh land.
const PRE_UPGRADE_INVALIDATED_REVISION = Number.MAX_SAFE_INTEGER;
const MAX_SQL_PARAMETERS = 100;
const ORPHAN_RETENTION_MS = 60 * 60 * 1000;
const ORPHAN_CLEANUP_LIMIT = 100;
const ORPHAN_CLEANUP_RETRY_MS = 60 * 1000;
// A multiple of the 100 tags a Workers Cache purge takes, so a flush's requests are full.
const PENDING_TOMBSTONE_FLUSH_LIMIT = 400;
const EDGE_FLUSH_BACKLOG_KEY = "edgeFlushBacklog";

type CacheMetadataEnv = {
  CACHE_BODIES: R2Bucket;
};

type PendingTombstoneRow = Record<string, SqlStorageValue> & {
  cache_key: string;
  edge_invalidate: number;
  edge_purge_complete: number;
  fresh_until: number | null;
  key_hash: string;
  object_key: string;
  r2_complete: number;
  revision: number;
  source_revision: number | null;
  swr_until: number | null;
};

/**
 * A queued R2 update: a tombstone, or with `stale` a soft invalidation that
 * republishes the source revision's response under a higher revision.
 */
type PendingR2Update = PurgedEntry & {
  stale?: { freshUntil: number; sourceRevision: number; swrUntil: number };
};

function metadataInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function normalizeTags(tags: string[]): string[] {
  const normalized = tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  return [...new Set(normalized)];
}

function* batches<T>(values: readonly T[], size: number): Generator<T[]> {
  for (let offset = 0; offset < values.length; offset += size) {
    yield values.slice(offset, offset + size);
  }
}

function storedEntryFromRow(row: EntryRow): StoredEntry | null {
  if (
    row.tombstoned ||
    row.active_revision === null ||
    row.object_key === null ||
    row.response_headers === null ||
    row.fresh_until === null ||
    row.swr_until === null
  ) {
    return null;
  }

  return {
    keyHash: row.key_hash,
    cacheKey: row.cache_key,
    activeRevision: row.active_revision,
    latestRevision: row.latest_revision,
    objectKey: row.object_key,
    statusText: row.status_text ?? "",
    responseHeaders: JSON.parse(row.response_headers) as [string, string][],
    freshUntil: row.fresh_until,
    swrUntil: row.swr_until,
    revalidator:
      row.revalidator_id === null
        ? null
        : {
            id: row.revalidator_id,
            args: JSON.parse(row.revalidator_args ?? "[]") as SerializableValue[],
          },
    expiryBehavior: row.expiry_behavior === "miss" ? "miss" : "regenerate",
    cacheTags: JSON.parse(row.cache_tags ?? "[]") as string[],
  };
}

function pendingEntryFromRow(row: PendingTombstoneRow): PurgedEntry {
  return {
    keyHash: row.key_hash,
    cacheKey: row.cache_key,
    objectKey: row.object_key,
    revision: row.revision,
    ...(row.edge_invalidate ? { edgeInvalidate: true } : {}),
  };
}

function storedEntriesFromRows(rows: EntryRow[]): StoredEntry[] {
  const entries: StoredEntry[] = [];

  for (const row of rows) {
    const entry = storedEntryFromRow(row);
    if (entry) {
      entries.push(entry);
    }
  }

  return entries;
}

export class CacheMetadata extends DurableObject<CacheMetadataEnv> {
  private cleanupAlarmKnown = false;

  constructor(ctx: DurableObjectState, env: CacheMetadataEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS entries (
          key_hash TEXT PRIMARY KEY,
          cache_key TEXT NOT NULL,
          active_revision INTEGER,
          latest_revision INTEGER NOT NULL,
          object_key TEXT,
          status_text TEXT,
          response_headers TEXT,
          fresh_until INTEGER,
          swr_until INTEGER,
          revalidator_id TEXT,
          revalidator_args TEXT,
          expiry_behavior TEXT,
          cache_tags TEXT,
          tombstoned INTEGER NOT NULL DEFAULT 0,
          replaced_revision INTEGER,
          invalidated_revision INTEGER
        );
        CREATE INDEX IF NOT EXISTS entries_cache_key ON entries(cache_key);
        CREATE INDEX IF NOT EXISTS entries_active_object_key
          ON entries(object_key) WHERE tombstoned = 0;
        CREATE TABLE IF NOT EXISTS entry_tags (
          tag TEXT NOT NULL,
          key_hash TEXT NOT NULL,
          PRIMARY KEY (tag, key_hash)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS entry_tags_key_hash ON entry_tags(key_hash);
        CREATE TABLE IF NOT EXISTS revalidation_claims (
          key_hash TEXT PRIMARY KEY,
          active_revision INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          claim_id TEXT NOT NULL,
          claimed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tag_invalidations (
          tag TEXT PRIMARY KEY,
          invalidated_at INTEGER NOT NULL,
          invalidation_sequence INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER,
          stale_at INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS metadata_schema_migrations (
          version INTEGER PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS metadata_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          tag_invalidation_sequence INTEGER NOT NULL,
          tombstone_sequence INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO metadata_state (singleton, tag_invalidation_sequence) VALUES (1, 0);
        CREATE TABLE IF NOT EXISTS key_invalidations (
          key_hash TEXT PRIMARY KEY,
          invalidation_sequence INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS pending_objects (
          object_key TEXT PRIMARY KEY,
          invalidation_sequence INTEGER NOT NULL DEFAULT 0,
          publishable INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS pending_objects_created_at ON pending_objects(created_at);
        CREATE TABLE IF NOT EXISTS pending_r2_tombstones (
          key_hash TEXT PRIMARY KEY,
          cache_key TEXT NOT NULL,
          object_key TEXT NOT NULL,
          revision INTEGER NOT NULL,
          r2_complete INTEGER NOT NULL DEFAULT 0,
          edge_purge_complete INTEGER NOT NULL DEFAULT 0,
          tombstone_sequence INTEGER NOT NULL DEFAULT 0,
          source_revision INTEGER,
          fresh_until INTEGER,
          swr_until INTEGER,
          edge_invalidate INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
      `);

      ctx.storage.transactionSync(() => {
        const migrations = new Set(
          ctx.storage.sql
            .exec<{ version: number }>(
              "SELECT version FROM metadata_schema_migrations WHERE version IN (2, 3, 4, 5, 6, 7, 8, 9, 10)",
            )
            .toArray()
            .map(({ version }) => version),
        );
        if (migrations.size === 9) return;

        const schemas = ctx.storage.sql
          .exec<{ name: string; sql: string }>(
            `SELECT name, sql FROM sqlite_schema
            WHERE type = 'table'
              AND name IN ('entries', 'tag_invalidations', 'metadata_state', 'pending_objects', 'pending_r2_tombstones')`,
          )
          .toArray();
        if (
          !migrations.has(2) &&
          !schemas
            .find(({ name }) => name === "tag_invalidations")
            ?.sql.includes("invalidation_sequence")
        ) {
          ctx.storage.sql.exec(
            "ALTER TABLE tag_invalidations ADD COLUMN invalidation_sequence INTEGER NOT NULL DEFAULT 0",
          );
        }
        if (
          !migrations.has(2) &&
          !schemas
            .find(({ name }) => name === "pending_objects")
            ?.sql.includes("invalidation_sequence")
        ) {
          ctx.storage.sql.exec(
            "ALTER TABLE pending_objects ADD COLUMN invalidation_sequence INTEGER NOT NULL DEFAULT 0",
          );
        }
        if (!migrations.has(2)) {
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (2)");
        }
        if (!migrations.has(3)) {
          if (
            !schemas.find(({ name }) => name === "pending_objects")?.sql.includes("publishable")
          ) {
            ctx.storage.sql.exec(
              "ALTER TABLE pending_objects ADD COLUMN publishable INTEGER NOT NULL DEFAULT 1",
            );
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (3)");
        }
        if (!migrations.has(4)) {
          const tombstones = schemas.find(({ name }) => name === "pending_r2_tombstones")?.sql;
          if (!tombstones?.includes("r2_complete")) {
            ctx.storage.sql.exec(
              "ALTER TABLE pending_r2_tombstones ADD COLUMN r2_complete INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (!tombstones?.includes("edge_purge_complete")) {
            ctx.storage.sql.exec(
              "ALTER TABLE pending_r2_tombstones ADD COLUMN edge_purge_complete INTEGER NOT NULL DEFAULT 0",
            );
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (4)");
        }
        if (!migrations.has(5)) {
          const metadataState = schemas.find(({ name }) => name === "metadata_state")?.sql;
          const tombstones = schemas.find(({ name }) => name === "pending_r2_tombstones")?.sql;
          if (!metadataState?.includes("tombstone_sequence")) {
            ctx.storage.sql.exec(
              "ALTER TABLE metadata_state ADD COLUMN tombstone_sequence INTEGER NOT NULL DEFAULT 0",
            );
          }
          if (!tombstones?.includes("tombstone_sequence")) {
            ctx.storage.sql.exec(
              "ALTER TABLE pending_r2_tombstones ADD COLUMN tombstone_sequence INTEGER NOT NULL DEFAULT 0",
            );
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (5)");
        }
        if (!migrations.has(6)) {
          ctx.storage.sql.exec("DELETE FROM entry_tags");
          const entries = ctx.storage.sql.exec<{ key_hash: string; cache_tags: string }>(
            "SELECT key_hash, cache_tags FROM entries WHERE cache_tags IS NOT NULL",
          );
          for (const entry of entries) {
            this.replaceEntryTags(entry.key_hash, JSON.parse(entry.cache_tags) as string[]);
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (6)");
        }
        if (!migrations.has(7)) {
          if (!schemas.find(({ name }) => name === "entries")?.sql.includes("expiry_behavior")) {
            ctx.storage.sql.exec("ALTER TABLE entries ADD COLUMN expiry_behavior TEXT");
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (7)");
        }
        if (!migrations.has(8)) {
          if (
            !schemas.find(({ name }) => name === "tag_invalidations")?.sql.includes("expires_at")
          ) {
            ctx.storage.sql.exec("ALTER TABLE tag_invalidations ADD COLUMN expires_at INTEGER");
          }
          const tombstones = schemas.find(({ name }) => name === "pending_r2_tombstones")?.sql;
          if (!tombstones?.includes("edge_invalidate")) {
            ctx.storage.sql.exec(`
              ALTER TABLE pending_r2_tombstones ADD COLUMN source_revision INTEGER;
              ALTER TABLE pending_r2_tombstones ADD COLUMN fresh_until INTEGER;
              ALTER TABLE pending_r2_tombstones ADD COLUMN swr_until INTEGER;
              ALTER TABLE pending_r2_tombstones ADD COLUMN edge_invalidate INTEGER NOT NULL DEFAULT 0;
            `);
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (8)");
        }
        if (!migrations.has(9)) {
          const entries = schemas.find(({ name }) => name === "entries")?.sql;
          if (!entries?.includes("replaced_revision")) {
            ctx.storage.sql.exec(`
              ALTER TABLE entries ADD COLUMN replaced_revision INTEGER;
              ALTER TABLE entries ADD COLUMN invalidated_revision INTEGER
                DEFAULT ${PRE_UPGRADE_INVALIDATED_REVISION};
            `);
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (9)");
        }
        if (!migrations.has(10)) {
          const tagInvalidations = schemas.find(({ name }) => name === "tag_invalidations")?.sql;
          if (!tagInvalidations?.includes("stale_at")) {
            ctx.storage.sql.exec(
              "ALTER TABLE tag_invalidations ADD COLUMN stale_at INTEGER NOT NULL DEFAULT 0",
            );
          }
          ctx.storage.sql.exec("INSERT INTO metadata_schema_migrations (version) VALUES (10)");
        }
      });
      ctx.storage.sql.exec(`
        CREATE INDEX IF NOT EXISTS pending_r2_tombstones_r2_pending
          ON pending_r2_tombstones(key_hash) WHERE r2_complete = 0;
        CREATE INDEX IF NOT EXISTS pending_r2_tombstones_edge_pending
          ON pending_r2_tombstones(key_hash)
          WHERE r2_complete = 1 AND edge_purge_complete = 0;
        CREATE INDEX IF NOT EXISTS pending_r2_tombstones_r2_sequence
          ON pending_r2_tombstones(tombstone_sequence, key_hash)
          WHERE r2_complete = 0;
        CREATE INDEX IF NOT EXISTS pending_r2_tombstones_edge_sequence
          ON pending_r2_tombstones(tombstone_sequence, key_hash)
          WHERE r2_complete = 1 AND edge_purge_complete = 0;
      `);
    });
  }

  private async ensureCleanupAlarm(createdAt: number): Promise<void> {
    if (this.cleanupAlarmKnown) return;
    await this.scheduleCleanupAlarm(createdAt + ORPHAN_RETENTION_MS);
  }

  private async scheduleCleanupAlarm(scheduledTime: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > scheduledTime) {
      await this.ctx.storage.setAlarm(scheduledTime);
    }
    this.cleanupAlarmKnown = true;
  }

  /**
   * Schedule the alarm that retries queued R2 and edge work, or with `edgeFlushAt` sends the edge
   * work then. Returns whether the alarm sends it, so the caller sends it otherwise.
   */
  private async scheduleEdgeFlush(edgeFlushAt?: number): Promise<boolean> {
    try {
      if (edgeFlushAt !== undefined) {
        // A backlog's reruns replace the alarm, so its last run restores this flush.
        const backlog = await this.ctx.storage.get<EdgeFlushBacklog>(EDGE_FLUSH_BACKLOG_KEY);
        if (backlog && (backlog.flushAt ?? Infinity) > edgeFlushAt) {
          await this.ctx.storage.put<EdgeFlushBacklog>(EDGE_FLUSH_BACKLOG_KEY, {
            ...backlog,
            flushAt: edgeFlushAt,
          });
        }
      }
      await this.scheduleCleanupAlarm(edgeFlushAt ?? Date.now() + ORPHAN_CLEANUP_RETRY_MS);
      return edgeFlushAt !== undefined;
    } catch (error) {
      this.logCleanupFailure(error);
      return false;
    }
  }

  private logCleanupFailure(error: unknown): void {
    console.error(
      JSON.stringify({
        message: "Workers Response Store cleanup scheduling failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  private tombstoneSequence(increment = false): number {
    const statement = increment
      ? `UPDATE metadata_state SET tombstone_sequence = tombstone_sequence + 1
        WHERE singleton = 1 RETURNING tombstone_sequence`
      : "SELECT tombstone_sequence FROM metadata_state WHERE singleton = 1";
    return this.ctx.storage.sql.exec<{ tombstone_sequence: number }>(statement).one()
      .tombstone_sequence;
  }

  private getR2TombstoneEdgePurger(): R2TombstoneEdgePurger {
    const factory = Reflect.get(this.ctx.exports, "ResponseStoreBinding") as
      | (R2TombstoneEdgePurger &
          ((options: { props: Record<string, never> }) => R2TombstoneEdgePurger))
      | undefined;
    if (typeof factory !== "function") {
      throw new Error("The ResponseStoreBinding entrypoint is not exported");
    }
    return factory({ props: {} });
  }

  private findMatchingEntryRows(options: ResponseStorePurgeOptions): EntryRow[];
  private findMatchingEntryRows(
    options: ResponseStorePurgeOptions,
    projection: "purge",
  ): PurgeEntryRow[];
  private findMatchingEntryRows(
    options: ResponseStorePurgeOptions,
    projection: "refresh",
  ): RefreshCandidateRow[];
  private findMatchingEntryRows(
    options: ResponseStorePurgeOptions,
    projection: "invalidate",
  ): InvalidateCandidateRow[];
  private findMatchingEntryRows(
    options: ResponseStorePurgeOptions,
    projection: "entry" | "invalidate" | "purge" | "refresh" = "entry",
  ): EntryRow[] | InvalidateCandidateRow[] | PurgeEntryRow[] | RefreshCandidateRow[] {
    const selectors: string[] = [];
    const parameters: string[] = [];
    if (!options.purgeEverything) {
      const tags = normalizeTags(options.tags ?? []);
      if (tags.length) {
        selectors.push(`entries.key_hash IN (
          SELECT key_hash FROM entry_tags
          WHERE tag IN (SELECT value FROM json_each(?))
        )`);
        parameters.push(JSON.stringify(tags));
      }
      if (options.pathPrefixes?.length) {
        selectors.push(`entries.key_hash IN (
          SELECT path_entry.key_hash FROM json_each(?) AS path_prefix
          JOIN entries AS path_entry
            ON path_entry.cache_key >= path_prefix.value
            AND path_entry.cache_key < path_prefix.value || char(127)
        )`);
        parameters.push(JSON.stringify(options.pathPrefixes));
      }
    }
    if (!options.purgeEverything && !selectors.length) return [];

    const conditions: string[] = [];
    if (projection === "entry") {
      conditions.push("tombstoned = 0 AND active_revision IS NOT NULL");
    }
    if (projection === "refresh") {
      conditions.push(REFRESHABLE_ENTRY);
    }
    if (!options.purgeEverything) {
      conditions.push(`(${selectors.join(" OR ")})`);
    }

    return this.ctx.storage.sql
      .exec<EntryRow>(
        `SELECT ${
          projection === "purge"
            ? "key_hash, cache_key, latest_revision, object_key"
            : projection === "refresh" || projection === "invalidate"
              ? `key_hash, cache_key, active_revision, latest_revision, object_key, fresh_until, swr_until, revalidator_id IS NOT NULL AS has_revalidator${
                  projection === "invalidate" ? `, ${REFRESHABLE_ENTRY} AS refreshable` : ""
                }`
              : "*"
        } FROM entries ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}`,
        ...parameters,
      )
      .toArray();
  }

  private replaceEntryTags(keyHash: string, tags: string[]): void {
    this.ctx.storage.sql.exec("DELETE FROM entry_tags WHERE key_hash = ?", keyHash);
    for (const batch of batches(normalizeTags(tags), MAX_SQL_PARAMETERS / 2)) {
      this.ctx.storage.sql.exec(
        `INSERT INTO entry_tags (tag, key_hash) VALUES ${batch.map(() => "(?, ?)").join(", ")}`,
        ...batch.flatMap((tag) => [tag, keyHash]),
      );
    }
  }

  async trackPendingObjects(objectKeys: string[], createdAt: number): Promise<void> {
    if (!objectKeys.length) {
      return;
    }

    this.ctx.storage.transactionSync(() => {
      for (const batch of batches(objectKeys, MAX_SQL_PARAMETERS / 2)) {
        const values = batch.flatMap((objectKey) => [objectKey, createdAt]);
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO pending_objects
            (object_key, created_at, publishable) VALUES ${batch
              .map(() => "(?, ?, 0)")
              .join(", ")}`,
          ...values,
        );
      }
    });
    await this.ensureCleanupAlarm(createdAt);
  }

  trackPendingObject(objectKey: string, createdAt: number): Promise<void> {
    return this.trackPendingObjects([objectKey], createdAt);
  }

  releaseWrite(keyHash: string, objectKey: string, claimId?: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM pending_objects WHERE object_key = ?", objectKey);
      if (claimId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM revalidation_claims WHERE key_hash = ? AND claim_id = ?",
          keyHash,
          claimId,
        );
      }
    });
  }

  finishPendingObjects(objectKeys: string[]): void {
    if (!objectKeys.length) {
      return;
    }

    this.ctx.storage.transactionSync(() => {
      for (const batch of batches(objectKeys, MAX_SQL_PARAMETERS)) {
        this.ctx.storage.sql.exec(
          `DELETE FROM pending_objects WHERE object_key IN (${batch.map(() => "?").join(", ")})`,
          ...batch,
        );
      }
    });
  }

  listExpiredPendingObjects(cutoff: number, limit: number): string[] {
    return this.ctx.storage.sql
      .exec<{ object_key: string }>(
        `SELECT pending_objects.object_key FROM pending_objects
        LEFT JOIN entries
          ON entries.object_key = pending_objects.object_key AND entries.tombstoned = 0
        WHERE pending_objects.created_at <= ? AND entries.object_key IS NULL
        ORDER BY pending_objects.created_at
        LIMIT ?`,
        cutoff,
        limit,
      )
      .toArray()
      .map((row) => row.object_key);
  }

  async sweepExpiredPendingObjects(cutoff = Date.now() - ORPHAN_RETENTION_MS): Promise<number> {
    this.cleanupAlarmKnown = false;
    const rows = this.ctx.storage.sql
      .exec<{
        active: number;
        created_at: number;
        object_key: string;
      }>(
        `SELECT pending_objects.object_key, pending_objects.created_at,
          entries.object_key IS NOT NULL AS active
        FROM pending_objects
        LEFT JOIN entries
          ON entries.object_key = pending_objects.object_key AND entries.tombstoned = 0
        ORDER BY pending_objects.created_at
        LIMIT ?`,
        ORPHAN_CLEANUP_LIMIT + 1,
      )
      .toArray();
    const batch = rows.slice(0, ORPHAN_CLEANUP_LIMIT);
    const activeObjectKeys = batch
      .filter(({ active }) => active)
      .map(({ object_key }) => object_key);
    const expired = batch.filter(({ active, created_at }) => !active && created_at <= cutoff);
    const expiredObjectKeys = expired.map(({ object_key }) => object_key);
    this.finishPendingObjects([...activeObjectKeys, ...expiredObjectKeys]);

    const next = batch.find(({ active, created_at }) => !active && created_at > cutoff);
    if (!next && rows.length > ORPHAN_CLEANUP_LIMIT) {
      await this.ctx.storage.setAlarm(Date.now());
      this.cleanupAlarmKnown = true;
    } else if (next) {
      await this.ensureCleanupAlarm(next.created_at);
    }

    return expiredObjectKeys.length;
  }

  async alarm(): Promise<void> {
    try {
      const remaining = await this.flushPendingTombstones();
      if (remaining.state === "backlog") {
        await this.ctx.storage.setAlarm(Date.now());
        this.cleanupAlarmKnown = true;
        return;
      }
      if (remaining.state === "queued") {
        // Work queued while this ran scheduled its own flush, which a backlog's reruns replaced
        // and this restores, or its caller is sending it now. A flush it scheduled stays, so the
        // work isn't sent ahead of its batch; otherwise this backs up its caller. R2 work left
        // over, which reads see, is retried within the minute either way.
        const flushAt = Math.min(
          remaining.flushAt ?? Infinity,
          (await this.ctx.storage.getAlarm()) ?? Infinity,
        );
        const r2Pending =
          this.ctx.storage.sql
            .exec<{
              pending: number;
            }>(
              "SELECT EXISTS(SELECT 1 FROM pending_r2_tombstones WHERE r2_complete = 0) AS pending",
            )
            .one().pending === 1;
        await this.scheduleCleanupAlarm(
          flushAt === Infinity || r2Pending
            ? Math.min(flushAt, Date.now() + ORPHAN_CLEANUP_RETRY_MS)
            : flushAt,
        );
        return;
      }
      await this.sweepExpiredPendingObjects();
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Workers Response Store orphan cleanup failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      // Work queued since this started keeps an earlier flush it scheduled, and work queued during
      // a backlog the flush it recorded.
      const backlog = await this.ctx.storage.get<EdgeFlushBacklog>(EDGE_FLUSH_BACKLOG_KEY);
      await this.scheduleCleanupAlarm(
        Math.min(backlog?.flushAt ?? Infinity, Date.now() + ORPHAN_CLEANUP_RETRY_MS),
      );
    }
  }

  async retryPendingTombstones(): Promise<boolean> {
    return (await this.flushPendingTombstones()).state !== "none";
  }

  /** Whether R2 or edge work is left once this run's batch is flushed, and why. */
  private async flushPendingTombstones(): Promise<TombstoneFlush> {
    const backlog = await this.ctx.storage.get<EdgeFlushBacklog>(EDGE_FLUSH_BACKLOG_KEY);
    // Edge work queued while this runs, or the backlog it continues, waits for the flush it
    // scheduled.
    const queuedThrough = backlog?.queuedThrough ?? this.tombstoneSequence();
    const drained = await this.drainPendingTombstones(PENDING_TOMBSTONE_FLUSH_LIMIT);
    if (drained.failures.length) {
      throw new AggregateError(
        drained.failures.map((failure) => new Error(failure)),
        "R2 tombstone cleanup failed",
      );
    }
    // Purges and invalidations are separate requests, so each kind gets a full flush's worth.
    const edgeBatches = [0, 1].map((edgeInvalidate) =>
      this.ctx.storage.sql
        .exec<PendingTombstoneRow>(
          `SELECT * FROM pending_r2_tombstones
          WHERE r2_complete = 1 AND edge_purge_complete = 0 AND edge_invalidate = ?
            AND tombstone_sequence <= ?
          ORDER BY key_hash LIMIT ?`,
          edgeInvalidate,
          queuedThrough,
          PENDING_TOMBSTONE_FLUSH_LIMIT,
        )
        .toArray()
        .map(pendingEntryFromRow),
    );
    const edgeEntries = edgeBatches.flat();
    if (edgeEntries.length) {
      const accepted = await this.getR2TombstoneEdgePurger().purgeR2TombstoneEdges(edgeEntries);
      // The retry sends only the requests that weren't accepted.
      if (accepted.length) this.markTombstonesEdgePurged(accepted);
      if (accepted.length < edgeEntries.length) {
        throw new Error("Workers Response Store cache purge is unavailable");
      }
    }
    if (
      drained.pending.length === PENDING_TOMBSTONE_FLUSH_LIMIT ||
      edgeBatches.some((batch) => batch.length === PENDING_TOMBSTONE_FLUSH_LIMIT)
    ) {
      // The backlog's rerun replaces any flush that work queued during this run scheduled.
      const scheduled = (await this.ctx.storage.getAlarm()) ?? Infinity;
      const flushAt = Math.min(backlog?.flushAt ?? Infinity, scheduled);
      await this.ctx.storage.put<EdgeFlushBacklog>(EDGE_FLUSH_BACKLOG_KEY, {
        queuedThrough,
        ...(flushAt === Infinity ? {} : { flushAt }),
      });
      return { state: "backlog" };
    }
    if (backlog) await this.ctx.storage.delete(EDGE_FLUSH_BACKLOG_KEY);
    const queued =
      this.ctx.storage.sql
        .exec<{
          pending: number;
        }>("SELECT EXISTS(SELECT 1 FROM pending_r2_tombstones) AS pending")
        .one().pending === 1;
    return {
      state: queued ? "queued" : "none",
      ...(backlog?.flushAt === undefined ? {} : { flushAt: backlog.flushAt }),
    };
  }

  async claimRevalidation(
    keyHash: string,
    activeRevision: number,
    cacheKey: string,
    objectKeyPrefix: string,
    now: number,
    leaseMs: number,
  ): Promise<RevalidationClaim | null> {
    const claim = this.ctx.storage.transactionSync(() => {
      const entry = this.ctx.storage.sql
        .exec<EntryRow>(
          `SELECT entries.*,
            revalidation_claims.active_revision AS claim_active_revision,
            revalidation_claims.expires_at AS claim_expires_at
          FROM entries
          LEFT JOIN revalidation_claims ON revalidation_claims.key_hash = entries.key_hash
          WHERE entries.key_hash = ? AND entries.cache_key = ?`,
          keyHash,
          cacheKey,
        )
        .toArray()[0];
      if (entry?.tombstoned || entry?.active_revision !== activeRevision) {
        return null;
      }

      const storedEntry = storedEntryFromRow(entry);
      if (!storedEntry?.revalidator) return null;

      if (entry.claim_active_revision === activeRevision && (entry.claim_expires_at ?? 0) > now) {
        return null;
      }

      const revision = entry.latest_revision + 1;
      const claimId = crypto.randomUUID();
      const objectKey = `${objectKeyPrefix}/${revision}`;

      this.ctx.storage.sql.exec(
        "UPDATE entries SET latest_revision = ? WHERE key_hash = ? AND active_revision = ?",
        revision,
        keyHash,
        activeRevision,
      );
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO revalidation_claims
          (key_hash, active_revision, revision, claim_id, claimed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
        keyHash,
        activeRevision,
        revision,
        claimId,
        now,
        now + leaseMs,
      );
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending_objects
          (object_key, created_at, invalidation_sequence)
        VALUES (?, ?, (SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1))`,
        objectKey,
        now,
      );

      return { claimId, entry: storedEntry, objectKey, revision };
    });
    if (claim) await this.ensureCleanupAlarm(now);
    return claim;
  }

  private reserveRevision(
    keyHash: string,
    cacheKey: string,
    current: { latest_revision: number } | undefined,
  ): number {
    const revision = (current?.latest_revision ?? 0) + 1;

    if (!current) {
      this.ctx.storage.sql.exec(
        `INSERT INTO entries (key_hash, cache_key, latest_revision, tombstoned, invalidated_revision)
        VALUES (?, ?, ?, 1, NULL)`,
        keyHash,
        cacheKey,
        revision,
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE entries SET cache_key = ?, latest_revision = ? WHERE key_hash = ?",
        cacheKey,
        revision,
        keyHash,
      );
    }

    return revision;
  }

  async reserveWrite(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    createdAt: number,
  ): Promise<WriteReservation> {
    const reservation = this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<{ active_revision: number | null; latest_revision: number }>(
          "SELECT active_revision, latest_revision FROM entries WHERE key_hash = ?",
          keyHash,
        )
        .toArray()[0];

      const revision = this.reserveRevision(keyHash, cacheKey, current);
      const objectKey = `${objectKeyPrefix}/${revision}`;
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending_objects
          (object_key, created_at, invalidation_sequence)
        VALUES (?, ?, (SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1))`,
        objectKey,
        createdAt,
      );
      return { objectKey, r2ObjectAbsent: current === undefined, revision };
    });
    await this.ensureCleanupAlarm(createdAt);
    return reservation;
  }

  async replaceFailedWrite(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    failedObjectKey: string,
    fenceTags: string[],
    createdAt: number,
  ): Promise<WriteReservation | null> {
    const reservation = this.ctx.storage.transactionSync(() => {
      const pending = this.ctx.storage.sql
        .exec<{ invalidation_sequence: number; publishable: number }>(
          "SELECT invalidation_sequence, publishable FROM pending_objects WHERE object_key = ?",
          failedObjectKey,
        )
        .toArray()[0];
      const currentInvalidationSequence = this.ctx.storage.sql
        .exec<{ tag_invalidation_sequence: number }>(
          "SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1",
        )
        .one().tag_invalidation_sequence;
      const keyInvalidationSequence = this.ctx.storage.sql
        .exec<{ invalidation_sequence: number }>(
          "SELECT invalidation_sequence FROM key_invalidations WHERE key_hash = ?",
          keyHash,
        )
        .toArray()[0]?.invalidation_sequence;
      this.ctx.storage.sql.exec(
        "DELETE FROM pending_objects WHERE object_key = ?",
        failedObjectKey,
      );
      if (
        !pending ||
        pending.publishable !== 1 ||
        (keyInvalidationSequence ?? 0) > pending.invalidation_sequence ||
        (currentInvalidationSequence > pending.invalidation_sequence &&
          this.getTagInvalidationMaximum(fenceTags, "invalidation_sequence") >
            pending.invalidation_sequence)
      ) {
        return null;
      }

      const current = this.ctx.storage.sql
        .exec<{ active_revision: number | null; latest_revision: number }>(
          "SELECT active_revision, latest_revision FROM entries WHERE key_hash = ?",
          keyHash,
        )
        .toArray()[0];
      const revision = this.reserveRevision(keyHash, cacheKey, current);
      const objectKey = `${objectKeyPrefix}/${revision}`;
      this.ctx.storage.sql.exec(
        `INSERT INTO pending_objects
          (object_key, created_at, invalidation_sequence) VALUES (?, ?, ?)`,
        objectKey,
        createdAt,
        currentInvalidationSequence,
      );
      return { objectKey, r2ObjectAbsent: false, revision };
    });
    if (reservation) await this.ensureCleanupAlarm(createdAt);
    return reservation;
  }

  async reserveRegeneration(
    keyHash: string,
    cacheKey: string,
    objectKeyPrefix: string,
    createdAt: number,
    expectedActiveRevision?: number,
    expectedLatestRevision?: number,
    observedRevision?: number,
  ): Promise<RegenerationReservation | null> {
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<EntryRow>(
          "SELECT * FROM entries WHERE key_hash = ? AND cache_key = ?",
          keyHash,
          cacheKey,
        )
        .toArray()[0];
      const entry = current ? storedEntryFromRow(current) : null;
      if (!entry) return null;
      if (
        (expectedActiveRevision !== undefined && entry.activeRevision !== expectedActiveRevision) ||
        (expectedLatestRevision !== undefined && entry.latestRevision !== expectedLatestRevision)
      ) {
        return null;
      }
      // The caller found `observedRevision` in R2 past its stale window, but the metadata moved
      // the entry on to a rewrite of that same body, such as a failed regeneration's re-store,
      // whose R2 write is still queued for the alarm's retry. The metadata's freshness is the
      // entry's: while it is servable, nothing is regenerated.
      if (
        observedRevision !== undefined &&
        entry.activeRevision > observedRevision &&
        createdAt < entry.swrUntil
      ) {
        const rewrite = this.ctx.storage.sql
          .exec<{ source_revision: number }>(
            `SELECT source_revision FROM pending_r2_tombstones
            WHERE key_hash = ? AND r2_complete = 0 AND revision = ?
              AND source_revision IS NOT NULL AND source_revision <= ?`,
            keyHash,
            entry.activeRevision,
            observedRevision,
          )
          .toArray()[0];
        if (rewrite) return { entry, pendingRewriteSource: rewrite.source_revision };
      }
      if (!entry.revalidator) return { entry };

      const revision = this.reserveRevision(keyHash, cacheKey, current);
      const objectKey = `${objectKeyPrefix}/${revision}`;
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending_objects
          (object_key, created_at, invalidation_sequence)
        VALUES (?, ?, (SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1))`,
        objectKey,
        createdAt,
      );
      return {
        entry,
        reservation: { objectKey, r2ObjectAbsent: false, revision },
      };
    });
    if (result?.reservation) await this.ensureCleanupAlarm(createdAt);
    return result;
  }

  /**
   * Re-store the entry a failed regeneration was replacing, as Next.js's
   * `ResponseCache.retainPreviousCacheEntry` does (packages/next/src/server/response-cache/index.ts),
   * and release the regeneration's reservation and claim. The entry's response stays active,
   * fresh again for `window.freshSeconds` and servable for `window.expireSeconds` from now
   * (capped, like a publication, by its tags' pending `expire` deadline). Reads then serve it,
   * and the next regeneration waits for that retry window, instead of every stale read, or every
   * read past its stale window, running one.
   *
   * It applies only while the failed regeneration is still the key's latest write: its
   * reservation is the latest revision and still publishable, its claim (if any) still held, and
   * the entry it regenerated still active. A write reserved since, a purge or an invalidation
   * wins, and the reservation is only released. Like an invalidation's stale rewrite, the entry
   * moves to a new revision, so no write reserved before the re-store publishes over it, and its
   * R2 object is queued for the same rewrite of its freshness: drained here, and retried by the
   * alarm if that fails. Its edge copy is already stale, so it needs no edge update: Workers
   * Cache revalidates it with the binding and gets the re-store.
   */
  async retainFailedRegeneration(
    keyHash: string,
    sourceRevision: number,
    revision: number,
    reservationObjectKey: string,
    window: RetainedWindow,
    claimId?: string,
  ): Promise<boolean> {
    const retained = this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<EntryRow>(
          `SELECT entries.*,
            revalidation_claims.claim_id AS claim_id,
            revalidation_claims.revision AS claim_revision,
            pending_objects.publishable AS pending_publishable
          FROM entries
          LEFT JOIN pending_objects ON pending_objects.object_key = ?
          LEFT JOIN revalidation_claims ON revalidation_claims.key_hash = entries.key_hash
          WHERE entries.key_hash = ?`,
          reservationObjectKey,
          keyHash,
        )
        .toArray()[0];
      const retainable =
        current !== undefined &&
        !current.tombstoned &&
        current.active_revision === sourceRevision &&
        current.latest_revision === revision &&
        current.object_key !== null &&
        current.response_headers !== null &&
        current.fresh_until !== null &&
        current.swr_until !== null &&
        current.pending_publishable === 1 &&
        (claimId === undefined ||
          (current.claim_id === claimId && current.claim_revision === revision));

      this.ctx.storage.sql.exec(
        "DELETE FROM pending_objects WHERE object_key = ?",
        reservationObjectKey,
      );
      if (claimId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM revalidation_claims WHERE key_hash = ? AND claim_id = ?",
          keyHash,
          claimId,
        );
      }
      if (!retainable) return false;

      const now = Date.now();
      const deadline = this.getTagExpiryDeadline(
        JSON.parse(current.cache_tags ?? "[]") as string[],
        now,
      );
      const freshUntil = Math.min(now + window.freshSeconds * 1000, deadline);
      const swrUntil = Math.min(now + window.expireSeconds * 1000, deadline);
      const retainedRevision = revision + 1;
      this.ctx.storage.sql.exec(
        `UPDATE entries SET
          latest_revision = ?, active_revision = ?, fresh_until = ?, swr_until = ?
        WHERE key_hash = ? AND active_revision = ?`,
        retainedRevision,
        retainedRevision,
        freshUntil,
        swrUntil,
        keyHash,
        sourceRevision,
      );
      // An undrained earlier rewrite's revision never reached R2, so it keeps its source, as an
      // invalidation does. Edge work already queued for the key keeps its kind and sequence; the
      // re-store adds none.
      this.ctx.storage.sql.exec(
        `INSERT INTO pending_r2_tombstones
          (key_hash, cache_key, object_key, revision, tombstone_sequence,
            source_revision, fresh_until, swr_until, edge_invalidate, edge_purge_complete)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)
        ON CONFLICT(key_hash) DO UPDATE SET
          cache_key = excluded.cache_key,
          object_key = excluded.object_key,
          revision = excluded.revision,
          source_revision = CASE
            WHEN pending_r2_tombstones.r2_complete = 0
              AND pending_r2_tombstones.source_revision IS NOT NULL
              AND pending_r2_tombstones.revision = excluded.source_revision
            THEN pending_r2_tombstones.source_revision
            ELSE excluded.source_revision
          END,
          fresh_until = excluded.fresh_until,
          swr_until = excluded.swr_until,
          r2_complete = 0`,
        keyHash,
        current.cache_key,
        current.object_key,
        retainedRevision,
        this.tombstoneSequence(),
        sourceRevision,
        freshUntil,
        swrUntil,
      );
      return true;
    });
    if (!retained) return false;

    let drained: TombstoneDrainResult;
    try {
      drained = await this.drainPendingTombstones(1, keyHash);
    } catch (error) {
      await this.scheduleCleanupAlarm(Date.now() + ORPHAN_CLEANUP_RETRY_MS).catch(
        (alarmError) => this.logCleanupFailure(alarmError),
      );
      throw error;
    }
    // A failed rewrite already scheduled its retry within the minute.
    if (drained.failures.length) {
      throw new AggregateError(
        drained.failures.map((failure) => new Error(failure)),
        "The re-stored entry's R2 rewrite failed",
      );
    }
    return true;
  }

  async publish(
    keyHash: string,
    revision: number,
    metadata: CandidateMetadata,
    claimId?: string,
    reservationObjectKey = metadata.objectKey,
    replaces?: RefreshedRevision,
  ): Promise<PublicationResult> {
    return this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<EntryRow>(
          `SELECT entries.*,
            revalidation_claims.active_revision AS claim_active_revision,
            revalidation_claims.claim_id AS claim_id,
            revalidation_claims.revision AS claim_revision,
            pending_objects.invalidation_sequence AS pending_invalidation_sequence,
            pending_objects.publishable AS pending_publishable,
            metadata_state.tag_invalidation_sequence AS current_invalidation_sequence
          FROM entries
          CROSS JOIN metadata_state
          LEFT JOIN pending_objects ON pending_objects.object_key = ?
          LEFT JOIN revalidation_claims ON revalidation_claims.key_hash = entries.key_hash
          WHERE entries.key_hash = ?`,
          reservationObjectKey,
          keyHash,
        )
        .toArray()[0];
      if (
        !current ||
        current.pending_invalidation_sequence === null ||
        current.pending_invalidation_sequence === undefined ||
        current.pending_publishable !== 1 ||
        revision > current.latest_revision ||
        (current.active_revision !== null && revision <= current.active_revision) ||
        // Another refresh of the revision this one read is already published and fresh. Like
        // Next.js, any other write still lands, last writer wins. Once that refresh is stale,
        // so is its edge copy, and this one lands without a purge, which also heals a key
        // whose winning refresh never reached R2. After an invalidation or purge of the key,
        // or of the soft tags the caller checked when reading (e.g. revalidatePath()), the two
        // may straddle it, so both land.
        (replaces !== undefined &&
          current.replaced_revision === replaces.revision &&
          (current.invalidated_revision === null ||
            current.invalidated_revision <= replaces.revision) &&
          current.fresh_until !== null &&
          Date.now() < current.fresh_until &&
          (replaces.tags === undefined ||
            this.getTagExpiration(replaces.tags) <= replaces.tagExpiration!)) ||
        (claimId !== undefined &&
          (current.claim_id !== claimId ||
            current.claim_revision !== revision ||
            current.claim_active_revision !== current.active_revision)) ||
        (metadata.fenceTags.length > 0 &&
          current.current_invalidation_sequence! > current.pending_invalidation_sequence &&
          this.getTagInvalidationMaximum(metadata.fenceTags, "invalidation_sequence") >
            current.pending_invalidation_sequence)
      ) {
        if (claimId) {
          this.ctx.storage.sql.exec(
            "DELETE FROM revalidation_claims WHERE key_hash = ? AND claim_id = ?",
            keyHash,
            claimId,
          );
        }
        this.ctx.storage.sql.exec(
          "DELETE FROM pending_objects WHERE object_key = ?",
          reservationObjectKey,
        );
        return {
          edgePurgeRequired: false,
          entry: current ? storedEntryFromRow(current) : null,
          published: false,
        };
      }

      // Like Next.js, a tag's pending `expire` deadline also expires entries
      // published before it.
      const now = Date.now();
      const deadline = this.getTagExpiryDeadline(metadata.cacheTags, now);
      let freshUntil = Math.min(metadata.freshUntil, deadline);
      let swrUntil = Math.min(metadata.swrUntil, deadline);
      // Like Next.js "use cache", an entry whose generation started before its tags were
      // purged, or before an `expire` deadline that has since passed, lands expired, and one
      // that started before they were invalidated lands stale. Only an invalidation between
      // generation start and the write's reservation gets here: the fence above drops a write
      // reserved before one. Workers clocks are coarse and frozen between I/O, so an
      // invalidation in the same millisecond as the start counts as after it.
      let startedBeforeInvalidation = false;
      if (metadata.generatedAt !== undefined) {
        if (
          this.getTagInvalidationMaximum(metadata.cacheTags, "invalidated_at") >=
            metadata.generatedAt ||
          this.hasTagExpiredSince(metadata.cacheTags, metadata.generatedAt, now)
        ) {
          freshUntil = Math.min(freshUntil, now);
          swrUntil = Math.min(swrUntil, now);
          startedBeforeInvalidation = true;
        } else if (
          this.getTagInvalidationMaximum(metadata.cacheTags, "stale_at") >= metadata.generatedAt
        ) {
          freshUntil = Math.min(freshUntil, now);
          startedBeforeInvalidation = true;
        }
      }
      const update = this.ctx.storage.sql.exec<{ key_hash: string }>(
        `UPDATE entries SET
          active_revision = ?, object_key = ?, status_text = ?, response_headers = ?,
          fresh_until = ?, swr_until = ?,
          revalidator_id = ?, revalidator_args = ?, expiry_behavior = ?, cache_tags = ?, tombstoned = 0,
          replaced_revision = ?,
          invalidated_revision = CASE invalidated_revision
            WHEN ${PRE_UPGRADE_INVALIDATED_REVISION} THEN active_revision
            ELSE invalidated_revision
          END
        WHERE key_hash = ? AND latest_revision >= ?
          AND (active_revision IS NULL OR active_revision < ?)
        RETURNING key_hash`,
        revision,
        metadata.objectKey,
        metadata.statusText,
        JSON.stringify(metadata.responseHeaders),
        freshUntil,
        swrUntil,
        metadata.revalidator?.id ?? null,
        metadata.revalidator ? JSON.stringify(metadata.revalidator.args) : null,
        metadata.expiryBehavior === "miss" ? "miss" : null,
        JSON.stringify(metadata.cacheTags),
        // Only a revision the key has reached is one this write can have replaced; 0 is a
        // miss of a key without one.
        replaces !== undefined && replaces.revision <= (current.active_revision ?? 0)
          ? replaces.revision
          : null,
        keyHash,
        revision,
        revision,
      );

      const published = update.toArray().length === 1;
      if (published) {
        this.replaceEntryTags(keyHash, metadata.cacheTags);
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM pending_objects WHERE object_key = ?",
        reservationObjectKey,
      );
      if (claimId) {
        this.ctx.storage.sql.exec(
          "DELETE FROM revalidation_claims WHERE key_hash = ? AND claim_id = ?",
          keyHash,
          claimId,
        );
      }

      const entry: StoredEntry = {
        keyHash,
        cacheKey: current.cache_key,
        activeRevision: revision,
        latestRevision: current.latest_revision,
        objectKey: metadata.objectKey,
        statusText: metadata.statusText,
        responseHeaders: metadata.responseHeaders,
        freshUntil,
        swrUntil,
        revalidator: metadata.revalidator,
        expiryBehavior: metadata.expiryBehavior,
        cacheTags: metadata.cacheTags,
      };

      // Like a first write, replacing a stale entry needs no purge: its edge copy went stale
      // with it. One without a revalidator ended there; Workers Cache revalidates one with a
      // revalidator on its next read, and gets this replacement. Nor does replacing a
      // tombstone once its edge purge completed: the edge holds no copy of the key, short of a
      // fill racing that purge (see the README). Either still needs one while a purge() or
      // invalidate() edge update for the key is queued.
      const replacedEdgeCopyGone =
        (current.tombstoned || (current.fresh_until !== null && now >= current.fresh_until)) &&
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM pending_r2_tombstones WHERE key_hash = ? AND edge_purge_complete = 0",
            keyHash,
          )
          .toArray().length === 0;
      return {
        edgePurgeRequired: published && current.active_revision !== null && !replacedEdgeCopyGone,
        entry: published ? entry : null,
        published,
        ...(published && (startedBeforeInvalidation || freshUntil <= now)
          ? { publishedStale: true }
          : {}),
      };
    });
  }

  async invalidatePublishedRevision(
    keyHash: string,
    revision: number,
    edgeFlushAt?: number,
  ): Promise<TombstoneDrainResult> {
    const queued = this.ctx.storage.transactionSync(() => {
      const current = this.ctx.storage.sql
        .exec<EntryRow>("SELECT * FROM entries WHERE key_hash = ?", keyHash)
        .toArray()[0];
      if (!current || current.active_revision !== revision || current.object_key === null) {
        return false;
      }

      const tombstoneRevision = current.latest_revision + 1;
      const tombstoneSequence = this.tombstoneSequence(true);
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending_r2_tombstones
          (key_hash, cache_key, object_key, revision, tombstone_sequence)
          VALUES (?, ?, ?, ?, ?)`,
        keyHash,
        current.cache_key,
        current.object_key,
        tombstoneRevision,
        tombstoneSequence,
      );
      this.ctx.storage.sql.exec(
        `UPDATE entries SET
          latest_revision = ?, active_revision = ?, object_key = NULL,
          status_text = NULL, response_headers = NULL, fresh_until = NULL,
          swr_until = NULL, revalidator_id = NULL, revalidator_args = NULL,
          expiry_behavior = NULL, cache_tags = NULL, tombstoned = 1, invalidated_revision = ?
        WHERE key_hash = ? AND active_revision = ?`,
        tombstoneRevision,
        tombstoneRevision,
        tombstoneRevision,
        keyHash,
        revision,
      );
      this.ctx.storage.sql.exec("DELETE FROM revalidation_claims WHERE key_hash = ?", keyHash);
      this.ctx.storage.sql.exec("DELETE FROM entry_tags WHERE key_hash = ?", keyHash);
      return true;
    });

    if (!queued) return { failures: [], pending: [], purged: [] };
    const edgeFlushScheduled = await this.scheduleEdgeFlush(edgeFlushAt);
    return {
      ...(await this.drainPendingTombstones(1, keyHash)),
      ...(edgeFlushScheduled ? { edgeFlushScheduled: true as const } : {}),
    };
  }

  /**
   * Queue a purge of the key's edge copy, which a put replacing the entry needs, for the alarm
   * to send at `edgeFlushAt` with the rest of the queued edge work. Called once the
   * replacement is in R2, so the edge can only refill with it. Work already queued for the
   * key purges instead of invalidating, and gets this revision, so a flush that listed it
   * before can't mark this purge sent. Returns whether the alarm will send it; if not, the
   * caller sends it and marks it sent.
   */
  async queueEdgePurge(keyHash: string, revision: number, edgeFlushAt: number): Promise<boolean> {
    this.ctx.storage.transactionSync(() =>
      this.ctx.storage.sql.exec(
        `INSERT INTO pending_r2_tombstones
        (key_hash, cache_key, object_key, revision, r2_complete, tombstone_sequence)
        SELECT key_hash, cache_key, COALESCE(object_key, ''), ?, 1, ?
        FROM entries WHERE key_hash = ?
      ON CONFLICT(key_hash) DO UPDATE SET
        revision = CASE
          WHEN pending_r2_tombstones.r2_complete = 1 THEN excluded.revision
          ELSE pending_r2_tombstones.revision
        END,
        tombstone_sequence = CASE
          WHEN pending_r2_tombstones.r2_complete = 1 THEN excluded.tombstone_sequence
          ELSE pending_r2_tombstones.tombstone_sequence
        END,
        edge_invalidate = 0,
        edge_purge_complete = 0`,
        revision,
        this.tombstoneSequence(true),
        keyHash,
      ),
    );
    return this.scheduleEdgeFlush(edgeFlushAt);
  }

  getEntry(keyHash: string): StoredEntry | null {
    const row = this.ctx.storage.sql
      .exec<EntryRow>("SELECT * FROM entries WHERE key_hash = ?", keyHash)
      .toArray()[0];
    return row ? storedEntryFromRow(row) : null;
  }

  private getTagInvalidationMaximum(
    tags: string[],
    column: "invalidated_at" | "invalidation_sequence" | "stale_at",
  ): number {
    const normalized = normalizeTags(tags);
    let expiration = 0;

    for (const batch of batches(normalized, MAX_SQL_PARAMETERS)) {
      const placeholders = batch.map(() => "?").join(", ");
      const row = this.ctx.storage.sql
        .exec<{ invalidated_at: number | null }>(
          `SELECT MAX(${column}) AS invalidated_at
          FROM tag_invalidations WHERE tag IN (${placeholders})`,
          ...batch,
        )
        .one();
      expiration = Math.max(expiration, row.invalidated_at ?? 0);
    }

    return expiration;
  }

  /** The earliest `expire` deadline still ahead of `now` among `tags`, or Infinity. */
  private getTagExpiryDeadline(tags: string[], now: number): number {
    let deadline = Number.POSITIVE_INFINITY;
    for (const batch of batches(normalizeTags(tags), MAX_SQL_PARAMETERS - 1)) {
      const row = this.ctx.storage.sql
        .exec<{ deadline: number | null }>(
          `SELECT MIN(expires_at) AS deadline FROM tag_invalidations
          WHERE expires_at > ? AND tag IN (${batch.map(() => "?").join(", ")})`,
          now,
          ...batch,
        )
        .one();
      deadline = Math.min(deadline, row.deadline ?? Number.POSITIVE_INFINITY);
    }
    return deadline;
  }

  /** Whether an `expire` deadline among `tags` passed at or after `since`, by `now`. */
  private hasTagExpiredSince(tags: string[], since: number, now: number): boolean {
    for (const batch of batches(normalizeTags(tags), MAX_SQL_PARAMETERS - 2)) {
      const expired = this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM tag_invalidations
          WHERE expires_at >= ? AND expires_at <= ? AND tag IN (${batch.map(() => "?").join(", ")})
          LIMIT 1`,
          since,
          now,
          ...batch,
        )
        .toArray();
      if (expired.length) return true;
    }
    return false;
  }

  getTagExpiration(tags: string[]): number {
    return this.getTagInvalidationMaximum(tags, "invalidated_at");
  }

  findRefreshCandidates(options: ResponseStoreRefreshOptions): StoredEntry[];
  findRefreshCandidates(
    options: ResponseStoreRefreshOptions,
    projection: "reservation",
  ): RefreshCandidate[];
  findRefreshCandidates(
    options: ResponseStoreRefreshOptions,
    projection?: "reservation",
  ): StoredEntry[] | RefreshCandidate[] {
    if (projection === undefined) {
      return storedEntriesFromRows(this.findMatchingEntryRows(options));
    }
    return this.findMatchingEntryRows(options, "refresh").map((row) => ({
      keyHash: row.key_hash,
      cacheKey: row.cache_key,
      activeRevision: row.active_revision,
      latestRevision: row.latest_revision,
      hasRevalidator: row.has_revalidator === 1,
    }));
  }

  /**
   * Fence writes reserved before an invalidation from publishing over it.
   * `invalidatedAt` also expires the tags for soft-tag reads; pass 0 to leave
   * their expiration unchanged. Like Next.js, `expiresAt` replaces the tags'
   * deadline for entries published before it; null keeps the current one.
   * `staleAt` marks the tags stale for entries generated before it; pass 0 to
   * leave it unchanged.
   */
  private recordInvalidations(
    keyHashes: string[],
    tags: string[],
    invalidatedAt: number,
    expiresAt: number | null,
    staleAt: number,
  ): void {
    this.ctx.storage.sql.exec(
      `UPDATE metadata_state SET tag_invalidation_sequence = tag_invalidation_sequence + 1
      WHERE singleton = 1`,
    );
    for (const batch of batches(keyHashes, MAX_SQL_PARAMETERS)) {
      this.ctx.storage.sql.exec(
        `INSERT INTO key_invalidations (key_hash, invalidation_sequence) VALUES ${batch
          .map(
            () => "(?, (SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1))",
          )
          .join(", ")}
        ON CONFLICT(key_hash) DO UPDATE SET invalidation_sequence =
          MAX(key_invalidations.invalidation_sequence, excluded.invalidation_sequence)`,
        ...batch,
      );
    }
    for (const batch of batches(tags, Math.floor(MAX_SQL_PARAMETERS / 4))) {
      this.ctx.storage.sql.exec(
        `INSERT INTO tag_invalidations
          (tag, invalidated_at, expires_at, stale_at, invalidation_sequence) VALUES ${batch
            .map(
              () =>
                "(?, ?, ?, ?, (SELECT tag_invalidation_sequence FROM metadata_state WHERE singleton = 1))",
            )
            .join(", ")}
        ON CONFLICT(tag) DO UPDATE SET invalidated_at =
          MAX(tag_invalidations.invalidated_at, excluded.invalidated_at),
          expires_at = COALESCE(excluded.expires_at, tag_invalidations.expires_at),
          stale_at = MAX(tag_invalidations.stale_at, excluded.stale_at),
          invalidation_sequence = MAX(
            tag_invalidations.invalidation_sequence,
            excluded.invalidation_sequence
          )`,
        ...batch.flatMap((tag) => [tag, invalidatedAt, expiresAt, staleAt]),
      );
    }
  }

  async purgeMatching(
    options: ResponseStorePurgeOptions,
    invalidatedAt = Date.now(),
    edgeFlushAt?: number,
  ): Promise<PurgeReservation> {
    const reservation = this.ctx.storage.transactionSync(() => {
      const matches = this.findMatchingEntryRows(options, "purge");
      const tombstoneSequence = this.tombstoneSequence(
        matches.some((row) => row.object_key !== null),
      );

      const tags = normalizeTags(options.tags ?? []);
      // A hard purge expires the tags now, replacing any later deadline.
      this.recordInvalidations(
        matches.map((row) => row.key_hash),
        tags,
        invalidatedAt,
        invalidatedAt,
        0,
      );

      for (const batch of batches(matches, MAX_SQL_PARAMETERS - 1)) {
        const active = batch.filter((row) => row.object_key !== null);
        for (const entryBatch of batches(active, MAX_SQL_PARAMETERS / 5)) {
          this.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO pending_r2_tombstones
              (key_hash, cache_key, object_key, revision, tombstone_sequence) VALUES ${entryBatch
                .map(() => "(?, ?, ?, ?, ?)")
                .join(", ")}`,
            ...entryBatch.flatMap((row) => [
              row.key_hash,
              row.cache_key,
              row.object_key!,
              row.latest_revision + 1,
              tombstoneSequence,
            ]),
          );
        }
        const keyHashes = batch.map((row) => row.key_hash);
        const placeholders = keyHashes.map(() => "?").join(", ");
        this.ctx.storage.sql.exec(
          `UPDATE entries SET
            latest_revision = latest_revision + 1,
            active_revision = latest_revision + 1,
            object_key = NULL,
            status_text = NULL,
            response_headers = NULL,
            fresh_until = NULL,
            swr_until = NULL,
            revalidator_id = NULL,
            revalidator_args = NULL,
            expiry_behavior = NULL,
            cache_tags = NULL,
            tombstoned = 1,
            invalidated_revision = latest_revision + 1
          WHERE key_hash IN (${placeholders})`,
          ...keyHashes,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM revalidation_claims WHERE key_hash IN (${placeholders})`,
          ...keyHashes,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM entry_tags WHERE key_hash IN (${placeholders})`,
          ...keyHashes,
        );
      }

      return {
        backingStoreUpdated: matches.length > 0 || tags.length > 0,
        pendingTombstones: matches.filter((row) => row.object_key !== null).length,
        tombstoneSequence,
      };
    });
    // Without a flush time, the caller sends the edge work, and the alarm only retries it.
    if (reservation.pendingTombstones > 0 && (await this.scheduleEdgeFlush(edgeFlushAt))) {
      return { ...reservation, edgeFlushScheduled: true };
    }
    return reservation;
  }

  /**
   * Mark matching entries stale without deleting them. Each entry moves to a
   * new revision with its freshness ended and its SWR window capped at
   * `expiresAt`, and its R2 object is queued for the same rewrite, so writes
   * reserved before the invalidation cannot publish over it.
   */
  async invalidateMatching(
    options: Pick<ResponseStoreInvalidateOptions, "tags" | "pathPrefixes">,
    invalidatedAt: number,
    expiresAt?: number,
    edgeFlushAt?: number,
  ): Promise<PurgeReservation> {
    const reservation = this.ctx.storage.transactionSync(() => {
      const rows = this.findMatchingEntryRows(options, "invalidate");
      const matches = rows.filter((row): row is InvalidateCandidateRow & RefreshCandidateRow =>
        Boolean(row.refreshable),
      );
      // A path can also match a key whose first write is still in flight. Like
      // purge, advance its revision so that write cannot publish, and record it as
      // invalidated, so a fill of the miss read before it isn't dropped as a duplicate.
      const reserved = rows.filter((row) => !row.refreshable).map((row) => row.key_hash);
      const tags = normalizeTags(options.tags ?? []);
      const tombstoneSequence = this.tombstoneSequence(matches.length > 0);
      this.recordInvalidations(
        rows.map((row) => row.key_hash),
        tags,
        0,
        expiresAt ?? null,
        invalidatedAt,
      );
      for (const batch of batches(reserved, MAX_SQL_PARAMETERS)) {
        this.ctx.storage.sql.exec(
          `UPDATE entries SET
            latest_revision = latest_revision + 1,
            active_revision = latest_revision + 1,
            invalidated_revision = latest_revision + 1
          WHERE tombstoned = 1 AND key_hash IN (${batch.map(() => "?").join(", ")})`,
          ...batch,
        );
      }

      // An undrained earlier invalidation's revision never reached R2, so keep
      // its source. A pending purge keeps its hard edge purge.
      for (const batch of batches(matches, MAX_SQL_PARAMETERS / 10)) {
        this.ctx.storage.sql.exec(
          `INSERT INTO pending_r2_tombstones
            (key_hash, cache_key, object_key, revision, tombstone_sequence,
              source_revision, fresh_until, swr_until, edge_invalidate) VALUES ${batch
                .map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?)")
                .join(", ")}
          ON CONFLICT(key_hash) DO UPDATE SET
            cache_key = excluded.cache_key,
            object_key = excluded.object_key,
            revision = excluded.revision,
            tombstone_sequence = excluded.tombstone_sequence,
            source_revision = CASE
              WHEN pending_r2_tombstones.r2_complete = 0
                AND pending_r2_tombstones.source_revision IS NOT NULL
                AND pending_r2_tombstones.revision = excluded.source_revision
              THEN pending_r2_tombstones.source_revision
              ELSE excluded.source_revision
            END,
            fresh_until = excluded.fresh_until,
            swr_until = excluded.swr_until,
            edge_invalidate = MIN(pending_r2_tombstones.edge_invalidate, excluded.edge_invalidate),
            r2_complete = 0,
            edge_purge_complete = 0`,
          ...batch.flatMap((row) => [
            row.key_hash,
            row.cache_key,
            row.object_key,
            row.latest_revision + 1,
            tombstoneSequence,
            row.active_revision,
            Math.min(row.fresh_until, invalidatedAt),
            Math.min(row.swr_until, expiresAt ?? row.swr_until),
            row.has_revalidator,
          ]),
        );
      }
      for (const batch of batches(matches, MAX_SQL_PARAMETERS - 2)) {
        const keyHashes = batch.map((row) => row.key_hash);
        const placeholders = keyHashes.map(() => "?").join(", ");
        this.ctx.storage.sql.exec(
          `UPDATE entries SET
            latest_revision = latest_revision + 1,
            active_revision = latest_revision + 1,
            fresh_until = MIN(fresh_until, ?),
            swr_until = MIN(swr_until, COALESCE(?, swr_until)),
            invalidated_revision = latest_revision + 1
          WHERE key_hash IN (${placeholders})`,
          invalidatedAt,
          expiresAt ?? null,
          ...keyHashes,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM revalidation_claims WHERE key_hash IN (${placeholders})`,
          ...keyHashes,
        );
      }

      return {
        backingStoreUpdated: matches.length > 0 || reserved.length > 0 || tags.length > 0,
        pendingTombstones: matches.length,
        tombstoneSequence,
      };
    });
    // Without a flush time, the caller sends the edge work, and the alarm only retries it.
    if (reservation.pendingTombstones > 0 && (await this.scheduleEdgeFlush(edgeFlushAt))) {
      return { ...reservation, edgeFlushScheduled: true };
    }
    return reservation;
  }

  private async writeR2Update(entry: PendingR2Update): Promise<PurgedEntry> {
    const { stale, ...updated } = entry;
    // Workers Cache must not refetch a tombstoned key's stale response.
    const completed = (tombstoned: boolean): PurgedEntry =>
      tombstoned ? { ...updated, edgeInvalidate: false } : updated;
    let failure: Error | undefined;
    for (let attempt = 0; attempt < MAX_R2_CAS_ATTEMPTS; attempt++) {
      if (attempt > 0) await waitBeforeR2Retry(attempt);
      let object: R2ObjectBody | null = null;
      try {
        object = stale ? await this.env.CACHE_BODIES.get(entry.objectKey) : null;
        const current = stale ? object : await this.env.CACHE_BODIES.head(entry.objectKey);
        const currentRevision = metadataInteger(current?.customMetadata?.latestRevision);
        const tombstoned = current?.customMetadata?.tombstoned === "1";
        if (currentRevision !== undefined && currentRevision >= entry.revision) {
          await object?.body.cancel();
          return completed(tombstoned);
        }
        // A stale rewrite republishes the source revision, or a stale copy of it
        // an earlier invalidation wrote. When R2 does not hold either (the source
        // write is still in flight or failed), tombstone the key instead so that
        // late write cannot publish it as fresh.
        const restale =
          stale !== undefined &&
          !tombstoned &&
          currentRevision !== undefined &&
          currentRevision >= stale.sourceRevision;
        if (object && !restale) await object.body.cancel();

        const stored = await this.env.CACHE_BODIES.put(
          entry.objectKey,
          restale && object ? object.body : new Uint8Array(),
          {
            onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: "*" },
            customMetadata:
              restale && object
                ? {
                    ...object.customMetadata,
                    latestRevision: String(entry.revision),
                    freshUntil: String(stale.freshUntil),
                    swrUntil: String(stale.swrUntil),
                  }
                : { latestRevision: String(entry.revision), tombstoned: "1" },
          },
        );
        if (stored) return completed(!restale);
        failure = undefined;
      } catch (error) {
        if (!isRetryableR2Error(error)) throw error;
        // A put that failed can leave the stale copy's body unread, holding its R2 connection.
        if (object && !object.body.locked) await object.body.cancel().catch(() => {});
        failure = error;
      }
    }
    const current = await this.env.CACHE_BODIES.head(entry.objectKey);
    const currentRevision = metadataInteger(current?.customMetadata?.latestRevision);
    if (currentRevision !== undefined && currentRevision >= entry.revision) {
      return completed(current?.customMetadata?.tombstoned === "1");
    }
    throw (
      failure ??
      new Error(
        `R2 revision ${entry.revision} could not be ${stale ? "invalidated" : "tombstoned"} after concurrent writes`,
      )
    );
  }

  private finishCompletedTombstones(entries: PurgedEntry[]): void {
    for (const batch of batches(entries, MAX_SQL_PARAMETERS / 2)) {
      this.ctx.storage.sql.exec(
        `DELETE FROM pending_r2_tombstones
        WHERE r2_complete = 1 AND edge_purge_complete = 1 AND (${batch
          .map(() => "(key_hash = ? AND revision = ?)")
          .join(" OR ")})`,
        ...batch.flatMap((entry) => [entry.keyHash, entry.revision]),
      );
    }
  }

  async drainPendingTombstones(
    limit: number,
    keyHash?: string,
    afterKeyHash?: string,
    tombstoneSequence?: number,
  ): Promise<TombstoneDrainResult> {
    const filters = ["r2_complete = 0"];
    const parameters: (number | string)[] = [];
    if (keyHash !== undefined) {
      filters.push("key_hash = ?");
      parameters.push(keyHash);
    }
    if (afterKeyHash !== undefined) {
      filters.push("key_hash > ?");
      parameters.push(afterKeyHash);
    }
    if (tombstoneSequence !== undefined) {
      filters.push("tombstone_sequence = ?");
      parameters.push(tombstoneSequence);
    }
    parameters.push(limit);
    const rows = this.ctx.storage.sql
      .exec<PendingTombstoneRow>(
        `SELECT * FROM pending_r2_tombstones
        WHERE ${filters.join(" AND ")}
        ORDER BY key_hash LIMIT ?`,
        ...parameters,
      )
      .toArray();
    const pending = rows.map(pendingEntryFromRow);
    const updates: PendingR2Update[] = rows.map((row, index) => ({
      ...pending[index]!,
      ...(row.source_revision !== null && row.fresh_until !== null && row.swr_until !== null
        ? {
            stale: {
              freshUntil: row.fresh_until,
              sourceRevision: row.source_revision,
              swrUntil: row.swr_until,
            },
          }
        : {}),
    }));
    const settled = await mapSettledWithR2Concurrency(updates, (update) =>
      this.writeR2Update(update),
    );
    const purged = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    this.ctx.storage.transactionSync(() => {
      for (const edgeInvalidate of [true, false]) {
        const completed = purged.filter(
          (entry) => Boolean(entry.edgeInvalidate) === edgeInvalidate,
        );
        for (const batch of batches(completed, MAX_SQL_PARAMETERS / 2 - 1)) {
          this.ctx.storage.sql.exec(
            // A purge queued for the key while the R2 write ran stays a purge.
            `UPDATE pending_r2_tombstones SET r2_complete = 1,
              edge_invalidate = MIN(edge_invalidate, ?) WHERE ${batch
                .map(() => "(key_hash = ? AND revision = ?)")
                .join(" OR ")}`,
            Number(edgeInvalidate),
            ...batch.flatMap((entry) => [entry.keyHash, entry.revision]),
          );
        }
      }
      this.finishCompletedTombstones(purged);
    });
    const failures = settled.flatMap((result) =>
      result.status === "rejected"
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
        : [],
    );
    // A failed rewrite is retried within the minute, even when its edge work waits for a later
    // batch.
    if (failures.length) {
      await this.scheduleCleanupAlarm(Date.now() + ORPHAN_CLEANUP_RETRY_MS).catch((error) =>
        this.logCleanupFailure(error),
      );
    }
    return {
      ...(rows.length ? { cursor: rows.at(-1)!.key_hash } : {}),
      failures,
      pending,
      purged,
    };
  }

  listPendingEdgePurges(limit: number, tombstoneSequence?: number): PurgedEntry[] {
    const sequenceFilter = tombstoneSequence === undefined ? "" : " AND tombstone_sequence = ?";
    return this.ctx.storage.sql
      .exec<PendingTombstoneRow>(
        `SELECT * FROM pending_r2_tombstones
        WHERE r2_complete = 1 AND edge_purge_complete = 0${sequenceFilter}
        ORDER BY key_hash LIMIT ?`,
        ...(tombstoneSequence === undefined ? [] : [tombstoneSequence]),
        limit,
      )
      .toArray()
      .map(pendingEntryFromRow);
  }

  markTombstonesEdgePurged(entries: PurgedEntry[]): void {
    this.ctx.storage.transactionSync(() => {
      for (const batch of batches(entries, MAX_SQL_PARAMETERS / 2)) {
        this.ctx.storage.sql.exec(
          `UPDATE pending_r2_tombstones SET edge_purge_complete = 1 WHERE ${batch
            .map(() => "(key_hash = ? AND revision = ?)")
            .join(" OR ")}`,
          ...batch.flatMap((entry) => [entry.keyHash, entry.revision]),
        );
      }
      this.finishCompletedTombstones(entries);
    });
  }

  markTombstonesEdgePurgedThrough(tombstoneSequence: number): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM pending_r2_tombstones
      WHERE r2_complete = 1 AND edge_purge_complete = 0 AND tombstone_sequence <= ?`,
      tombstoneSequence,
    );
  }

  inspect(): StoredEntry[] {
    const rows = this.ctx.storage.sql
      .exec<EntryRow>("SELECT * FROM entries ORDER BY cache_key")
      .toArray();
    return storedEntriesFromRows(rows);
  }
}
