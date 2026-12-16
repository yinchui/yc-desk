// oxlint-disable effecttsgo/node-builtin-import -- the guard needs bigint stat identity (ino/dev), SHA-256, and native realpath, which Effect's FileSystem does not expose
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** Volume + file id + size + mtime; used to detect replacement and external rewrites. */
export type FileIdentity = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeMs: number;
};

export type ResolvedPath = {
  readonly requested: string;
  readonly real: string;
  readonly exists: boolean;
  readonly identity: FileIdentity | null;
};

export type Snapshot = {
  readonly real: string;
  readonly identity: FileIdentity;
  readonly hash: string;
};

export class WorkspaceGuardEscapeError extends Schema.TaggedError<WorkspaceGuardEscapeError>()(
  "WorkspaceGuardEscapeError",
  { root: Schema.String, path: Schema.String, resolvedPath: Schema.String },
) {
  override get message(): string {
    return `Workspace path '${this.path}' resolves outside '${this.root}' (${this.resolvedPath}).`;
  }
}

export class WorkspaceGuardDevicePathError extends Schema.TaggedError<WorkspaceGuardDevicePathError>()(
  "WorkspaceGuardDevicePathError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Workspace path '${this.path}' names a Windows device.`;
  }
}

export class WorkspaceGuardAdsPathError extends Schema.TaggedError<WorkspaceGuardAdsPathError>()(
  "WorkspaceGuardAdsPathError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Workspace path '${this.path}' names an alternate data stream.`;
  }
}

export class WorkspaceGuardFileReplacedError extends Schema.TaggedError<WorkspaceGuardFileReplacedError>()(
  "WorkspaceGuardFileReplacedError",
  { path: Schema.String },
) {
  override get message(): string {
    return `File '${this.path}' was replaced between snapshot and commit.`;
  }
}

export class WorkspaceGuardPathChangedError extends Schema.TaggedError<WorkspaceGuardPathChangedError>()(
  "WorkspaceGuardPathChangedError",
  { path: Schema.String, resolvedPath: Schema.String },
) {
  override get message(): string {
    return `Workspace path '${this.path}' now resolves to a different location '${this.resolvedPath}'.`;
  }
}

export class WorkspaceGuardExternalChangeError extends Schema.TaggedError<WorkspaceGuardExternalChangeError>()(
  "WorkspaceGuardExternalChangeError",
  { path: Schema.String, backupPath: Schema.String },
) {
  override get message(): string {
    return `File '${this.path}' changed externally between snapshot and commit; original content preserved at '${this.backupPath}'.`;
  }
}

export class WorkspaceGuardOperationError extends Schema.TaggedError<WorkspaceGuardOperationError>()(
  "WorkspaceGuardOperationError",
  { path: Schema.String, operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Workspace guard '${this.operation}' failed at '${this.path}'.`;
  }
}

export type WorkspaceGuardError =
  | WorkspaceGuardEscapeError
  | WorkspaceGuardDevicePathError
  | WorkspaceGuardAdsPathError
  | WorkspaceGuardFileReplacedError
  | WorkspaceGuardPathChangedError
  | WorkspaceGuardExternalChangeError
  | WorkspaceGuardOperationError;

const WINDOWS_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CLOCK$",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

/** A device name in any segment, a `\\.\` namespace, or a bare device path. */
export function isDevicePath(value: string): boolean {
  const normalized = value.replaceAll("/", "\\");
  if (normalized.startsWith("\\\\.\\")) return true;
  for (const segment of normalized.split("\\")) {
    const base = segment.split(":")[0]!.replace(/[. ]+$/, "");
    if (WINDOWS_DEVICE_NAMES.has(base.toUpperCase())) return true;
  }
  return false;
}

/** A colon is only ever the drive separator at index 1; any other colon is a stream. */
export function hasAlternateDataStream(value: string): boolean {
  const normalized = value.replaceAll("/", "\\");
  const first = normalized.indexOf(":");
  return first !== -1 && (first !== 1 || normalized.indexOf(":", 2) !== -1);
}

// Windows' native realpath fails with UNKNOWN on some FUSE drives; Node's JS realpath walks lstat.
const realpathWithFallback = (target: string): Promise<string> =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });

/** Resolve the nearest existing ancestor and re-append the still-missing tail. */
const resolveNearestRealPath = async (absolutePath: string): Promise<string> => {
  let candidate = absolutePath;
  for (;;) {
    try {
      return NodePath.join(
        await realpathWithFallback(candidate),
        NodePath.relative(candidate, absolutePath),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
};

const isInsideRealRoot = (realRoot: string, realPath: string): boolean => {
  const relative = NodePath.relative(realRoot, realPath);
  return !(
    relative.startsWith(`..${NodePath.sep}`) ||
    relative === ".." ||
    NodePath.isAbsolute(relative)
  );
};

const identityOf = (stats: NodeFS.BigIntStats): FileIdentity => ({
  dev: stats.dev,
  ino: stats.ino,
  size: stats.size,
  mtimeMs: Number(stats.mtimeMs),
});

const sha256 = (data: Buffer): string => NodeCrypto.createHash("sha256").update(data).digest("hex");

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "ENOENT" ||
  (error as NodeJS.ErrnoException).code === "ENOTDIR";

export class WorkspaceGuard extends Context.Service<
  WorkspaceGuard,
  {
    /** Resolves each path, verifies the project boundary, and captures file identity. */
    readonly resolve: (
      projectRoot: string,
      paths: readonly string[],
    ) => Effect.Effect<readonly ResolvedPath[], WorkspaceGuardError>;
    /** Resolves and hashes every existing file; new paths are not snapshotted. */
    readonly snapshot: (
      projectRoot: string,
      paths: readonly string[],
    ) => Effect.Effect<readonly Snapshot[], WorkspaceGuardError>;
    /** Re-verifies identity and content; external changes back up the current file and block. */
    readonly verifyBeforeWrite: (
      projectRoot: string,
      snapshots: readonly Snapshot[],
    ) => Effect.Effect<void, WorkspaceGuardError>;
  }
>()("t3/team/WorkspaceGuard") {}

const BACKUP_SUFFIX = ".yc-backup";

const make = () => {
  const realRoot = Effect.fnUntraced(function* (projectRoot: string) {
    const absolute = NodePath.resolve(projectRoot);
    return yield* Effect.tryPromise({
      try: () => realpathWithFallback(absolute),
      catch: (cause) =>
        new WorkspaceGuardOperationError({
          path: absolute,
          operation: "realpath-root",
          cause,
        }),
    });
  });

  const statMaybe = async (realPath: string): Promise<FileIdentity | null> => {
    try {
      return identityOf(await NodeFSP.stat(realPath, { bigint: true }));
    } catch (cause) {
      if (isMissing(cause)) return null;
      throw cause;
    }
  };

  const statIdentity = Effect.fnUntraced(function* (realPath: string) {
    return yield* Effect.tryPromise({
      try: () => statMaybe(realPath),
      catch: (cause) =>
        new WorkspaceGuardOperationError({
          path: realPath,
          operation: "stat",
          cause,
        }),
    });
  });

  const resolveRealPath = Effect.fnUntraced(function* (absolute: string) {
    return yield* Effect.tryPromise({
      try: () => resolveNearestRealPath(absolute),
      catch: (cause) =>
        new WorkspaceGuardOperationError({
          path: absolute,
          operation: "realpath",
          cause,
        }),
    });
  });

  const resolve = Effect.fn("WorkspaceGuard.resolve")(function* (
    projectRoot: string,
    paths: readonly string[],
  ) {
    const root = yield* realRoot(projectRoot);
    return yield* Effect.forEach(paths, (requested) =>
      Effect.gen(function* () {
        if (isDevicePath(requested)) {
          return yield* new WorkspaceGuardDevicePathError({ path: requested });
        }
        if (hasAlternateDataStream(requested)) {
          return yield* new WorkspaceGuardAdsPathError({ path: requested });
        }
        const absolute = NodePath.resolve(requested);
        const real = yield* resolveRealPath(absolute);
        if (!isInsideRealRoot(root, real)) {
          return yield* new WorkspaceGuardEscapeError({
            root,
            path: requested,
            resolvedPath: real,
          });
        }
        const identity = yield* statIdentity(real);
        return { requested, real, exists: identity !== null, identity } satisfies ResolvedPath;
      }),
    );
  });

  const snapshot = Effect.fn("WorkspaceGuard.snapshot")(function* (
    projectRoot: string,
    paths: readonly string[],
  ) {
    const resolved = yield* resolve(projectRoot, paths);
    const existing = resolved.filter(
      (entry): entry is ResolvedPath & { readonly identity: FileIdentity } =>
        entry.identity !== null,
    );
    return yield* Effect.forEach(existing, (entry) =>
      Effect.gen(function* () {
        const hash = yield* Effect.tryPromise({
          try: async () => sha256(await NodeFSP.readFile(entry.real)),
          catch: (cause) =>
            new WorkspaceGuardOperationError({
              path: entry.real,
              operation: "hash",
              cause,
            }),
        });
        return { real: entry.real, identity: entry.identity, hash } satisfies Snapshot;
      }),
    );
  });

  const verifyBeforeWrite = Effect.fn("WorkspaceGuard.verifyBeforeWrite")(function* (
    projectRoot: string,
    snapshots: readonly Snapshot[],
  ) {
    const root = yield* realRoot(projectRoot);
    yield* Effect.forEach(snapshots, (snap) =>
      Effect.gen(function* () {
        const resolved = yield* resolveRealPath(snap.real);
        if (!isInsideRealRoot(root, resolved)) {
          return yield* new WorkspaceGuardEscapeError({
            root,
            path: snap.real,
            resolvedPath: resolved,
          });
        }
        if (resolved !== snap.real) {
          return yield* new WorkspaceGuardPathChangedError({
            path: snap.real,
            resolvedPath: resolved,
          });
        }
        const current = yield* statIdentity(snap.real);
        if (
          current === null ||
          current.dev !== snap.identity.dev ||
          current.ino !== snap.identity.ino
        ) {
          return yield* new WorkspaceGuardFileReplacedError({ path: snap.real });
        }
        const hash = yield* Effect.tryPromise({
          try: async () => sha256(await NodeFSP.readFile(snap.real)),
          catch: (cause) =>
            new WorkspaceGuardOperationError({
              path: snap.real,
              operation: "hash",
              cause,
            }),
        });
        if (hash === snap.hash) return;
        const backupPath = `${snap.real}${BACKUP_SUFFIX}`;
        yield* Effect.tryPromise({
          try: () => NodeFSP.copyFile(snap.real, backupPath),
          catch: (cause) =>
            new WorkspaceGuardOperationError({
              path: snap.real,
              operation: "backup",
              cause,
            }),
        });
        return yield* new WorkspaceGuardExternalChangeError({
          path: snap.real,
          backupPath,
        });
      }),
    );
  });

  return WorkspaceGuard.of({ resolve, snapshot, verifyBeforeWrite });
};

export const layer = Layer.sync(WorkspaceGuard, make);
