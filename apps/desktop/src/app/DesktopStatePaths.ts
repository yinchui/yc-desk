// oxlint-disable effecttsgo/node-builtin-import -- desktop data-directory resolution runs synchronously before Electron is ready and must resolve junctions without yielding.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

const ORIGINAL_T3_BASE_NAME = ".t3";

export const isOriginalT3BaseDir = (value: string): boolean =>
  value.split(/[\\/]/).some((segment) => segment === ORIGINAL_T3_BASE_NAME);

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 && !isOriginalT3BaseDir(trimmed) ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.t3Home), () =>
    input.joinPath(input.homeDirectory, ".yc-desk"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t3Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}

interface PathResolutionOps {
  readonly joinPath: JoinPath;
  readonly exists: (path: string) => boolean;
  readonly realPath: (path: string) => string;
  readonly dirname: (path: string) => string;
  readonly basename: (path: string) => string;
}

function resolvesIntoOriginalT3(input: PathResolutionOps & { readonly path: string }): boolean {
  let current = input.path;
  const tail: string[] = [];
  while (true) {
    if (input.exists(current)) {
      let resolved: string;
      try {
        resolved = input.realPath(current);
      } catch {
        return true;
      }
      const resolvedPath = tail.length === 0 ? resolved : input.joinPath(resolved, ...tail);
      return isOriginalT3BaseDir(resolvedPath);
    }
    const parent = input.dirname(current);
    if (parent === current) {
      return isOriginalT3BaseDir(input.path);
    }
    tail.unshift(input.basename(current));
    current = parent;
  }
}

export function resolveDesktopBaseDirSafely(input: {
  readonly candidate: string;
  readonly fallback: string;
  readonly joinPath: JoinPath;
  readonly exists?: (path: string) => boolean;
  readonly realPath?: (path: string) => string;
  readonly dirname?: (path: string) => string;
  readonly basename?: (path: string) => string;
}): string {
  const ops: PathResolutionOps = {
    joinPath: input.joinPath,
    exists: input.exists ?? ((value) => NodeFS.existsSync(value)),
    realPath: input.realPath ?? ((value) => NodeFS.realpathSync.native(value)),
    dirname: input.dirname ?? NodePath.dirname,
    basename: input.basename ?? NodePath.basename,
  };
  if (!resolvesIntoOriginalT3({ ...ops, path: input.candidate })) {
    return input.candidate;
  }
  if (resolvesIntoOriginalT3({ ...ops, path: input.fallback })) {
    throw new Error("YC Desk cannot use a data directory that resolves to the original .t3 home");
  }
  return input.fallback;
}
