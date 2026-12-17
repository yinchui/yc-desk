import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { conflict, sortClaims, type Claim } from "./FileClaims.ts";

export type LeaseState = "active" | "queued" | "released";

export type LeaseKey = {
  readonly workspace: string;
  readonly room: string;
  readonly taskId: string;
};

export type LeaseRecord = {
  readonly taskId: string;
  readonly claims: readonly Claim[];
  readonly state: LeaseState;
};

/** A stop is terminal only once the member confirmed the run actually stopped. */
export type StopDisposition = {
  readonly terminal: boolean;
};

/**
 * When the provider cannot enforce file isolation, the scheduler (B9) must pick
 * one of these instead of writing the shared tree directly. B7 exposes only the
 * allowed modes; the choice and its dispatch belong to B9.
 */
export const UNENFORCED_WRITE_MODES = ["isolated-copy", "controlled-merge"] as const;
export type UnenforcedWriteMode = (typeof UNENFORCED_WRITE_MODES)[number];

export class FileLeaseStopNotConfirmedError extends Schema.TaggedError<FileLeaseStopNotConfirmedError>()(
  "FileLeaseStopNotConfirmedError",
  { taskId: Schema.String },
) {
  override get message(): string {
    return `Lease for task ${this.taskId} cannot be released before its stop is confirmed terminal.`;
  }
}

export type FileLeaseStoreError = FileLeaseStopNotConfirmedError | SqlError.SqlError;

type PersistedLease = {
  readonly taskId: string;
  readonly claims: readonly Claim[];
  readonly state: LeaseState;
};

// Tagged rows in yc_task so the lease set and B9's task rows share one table.
const LEASE_PREFIX = "lease:";

const encodeLease = (state: LeaseState, claims: readonly Claim[]): string =>
  JSON.stringify({ state, claims: sortClaims(claims) });

const isClaim = (value: unknown): value is Claim =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  typeof (value as { path: unknown }).path === "string" &&
  "write" in value &&
  typeof (value as { write: unknown }).write === "boolean";

const decodeLease = (taskId: string, body: string): PersistedLease | null => {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { state, claims } = value as { state?: unknown; claims?: unknown };
  if (state !== "active" && state !== "queued" && state !== "released") return null;
  if (!Array.isArray(claims) || !claims.every(isClaim)) return null;
  return { taskId, claims, state };
};

export class FileLeaseStore extends Context.Service<
  FileLeaseStore,
  {
    /** Atomically records the whole lease set; "active" only when nothing conflicts, else "queued". */
    readonly acquire: (
      key: LeaseKey,
      claims: readonly Claim[],
    ) => Effect.Effect<LeaseState, SqlError.SqlError>;
    readonly check: (key: LeaseKey) => Effect.Effect<LeaseRecord | undefined, SqlError.SqlError>;
    /** Releases only after a confirmed terminal stop; uncertain stops keep the lease. */
    readonly release: (
      key: LeaseKey,
      disposition: StopDisposition,
    ) => Effect.Effect<void, FileLeaseStoreError>;
  }
>()("t3/team/FileLeaseStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const acquire = Effect.fn("FileLeaseStore.acquire")(function* (
    key: LeaseKey,
    claims: readonly Claim[],
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // BEGIN IMMEDIATE serializes competing tasks: the second sees the first's row.
        const rows = yield* sql<{ readonly id: string; readonly body: string }>`
          SELECT id, body FROM yc_task
          WHERE workspace = ${key.workspace} AND room = ${key.room}`;
        const active = rows.flatMap((row) => {
          if (!row.id.startsWith(LEASE_PREFIX)) return [];
          const taskId = row.id.slice(LEASE_PREFIX.length);
          // Re-acquiring the same task must not conflict with its own active lease.
          if (taskId === key.taskId) return [];
          const record = decodeLease(taskId, row.body);
          return record?.state === "active" ? [record.claims] : [];
        });
        const normalized = sortClaims(claims);
        const blocked = normalized.some((claim) =>
          active.some((existing) => existing.some((other) => conflict(claim, other))),
        );
        const state: LeaseState = blocked ? "queued" : "active";
        yield* sql`
          INSERT INTO yc_task (workspace, room, id, revision, body)
          VALUES (${key.workspace}, ${key.room}, ${LEASE_PREFIX + key.taskId}, 0, ${encodeLease(state, normalized)})
          ON CONFLICT(workspace, room, id) DO UPDATE SET body = excluded.body`;
        return state;
      }),
    );
  });

  const check = Effect.fn("FileLeaseStore.check")(function* (key: LeaseKey) {
    const rows = yield* sql<{ readonly id: string; readonly body: string }>`
      SELECT id, body FROM yc_task
      WHERE workspace = ${key.workspace} AND room = ${key.room} AND id = ${LEASE_PREFIX + key.taskId}`;
    if (rows.length === 0) return undefined;
    return decodeLease(key.taskId, rows[0]!.body) ?? undefined;
  });

  const release = Effect.fn("FileLeaseStore.release")(function* (
    key: LeaseKey,
    disposition: StopDisposition,
  ) {
    if (!disposition.terminal) {
      return yield* new FileLeaseStopNotConfirmedError({ taskId: key.taskId });
    }
    return yield* sql.withTransaction(
      sql`
        UPDATE yc_task SET body = ${encodeLease("released", [])}
        WHERE workspace = ${key.workspace} AND room = ${key.room} AND id = ${LEASE_PREFIX + key.taskId}`,
    );
  });

  return FileLeaseStore.of({ acquire, check, release });
});

export const layer = Layer.effect(FileLeaseStore, make);
