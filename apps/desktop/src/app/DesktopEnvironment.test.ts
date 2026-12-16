import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.yc-desk/dev");
      assert.equal(production.stateDir, "/Users/alice/.yc-desk/userdata");
    }),
  );

  it.effect("rejects a base directory junction that resolves into the original .t3 home", () =>
    Effect.gen(function* () {
      const result = yield* DesktopEnvironment.resolveDesktopBaseDirSafely({
        candidate: "/Users/alice/yc-desk-link",
        fallback: "/Users/alice/.yc-desk",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodePath.layerPosix,
            FileSystem.layerNoop({
              exists: (p) => Effect.succeed(p === "/Users/alice/yc-desk-link"),
              realPath: () => Effect.succeed("/Users/alice/.t3"),
            }),
          ),
        ),
      );

      assert.equal(result, "/Users/alice/.yc-desk");
    }),
  );

  it.effect("keeps a base directory that resolves outside the original .t3 home", () =>
    Effect.gen(function* () {
      const result = yield* DesktopEnvironment.resolveDesktopBaseDirSafely({
        candidate: "/Users/alice/yc-desk-link",
        fallback: "/Users/alice/.yc-desk",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodePath.layerPosix,
            FileSystem.layerNoop({
              exists: (p) => Effect.succeed(p === "/Users/alice/yc-desk-link"),
              realPath: () => Effect.succeed("/Users/alice/yc-desk-real"),
            }),
          ),
        ),
      );

      assert.equal(result, "/Users/alice/yc-desk-link");
    }),
  );

  it.effect("resolves a not-yet-created base dir through its nearest existing ancestor", () =>
    Effect.gen(function* () {
      const result = yield* DesktopEnvironment.resolveDesktopBaseDirSafely({
        candidate: "/Users/alice/.yc-desk",
        fallback: "/Users/alice/.yc-desk",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodePath.layerPosix,
            FileSystem.layerNoop({
              exists: (p) => Effect.succeed(p === "/Users/alice"),
              realPath: () => Effect.succeed("/real/alice"),
            }),
          ),
        ),
      );

      assert.equal(result, "/Users/alice/.yc-desk");
    }),
  );
});
