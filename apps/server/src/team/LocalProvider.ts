import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export type LocalProviderAvailability = "unavailable" | "login" | "unknown" | "ready";

type Probe = {
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly status: string;
  readonly auth: { readonly status: string };
};

export function availability(p: Probe, localCli: boolean): LocalProviderAvailability {
  if (!localCli || !p.installed || !p.enabled || ["error", "disabled"].includes(p.status)) {
    return "unavailable";
  }
  if (p.auth.status === "unauthenticated") return "login";
  return p.auth.status === "authenticated" && p.status === "ready" ? "ready" : "unknown";
}

/**
 * Drivers that run a local CLI on this machine. Remote delegation, the ACP
 * registry of remote agents, proxy and mock drivers are not local: an
 * `installed: true` report from them must not admit a team member.
 */
const LOCAL_CLI_DRIVERS = new Set<ProviderDriverKind>([
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("cursor"),
  ProviderDriverKind.make("fx"),
  ProviderDriverKind.make("kiro"),
  ProviderDriverKind.make("muse"),
  ProviderDriverKind.make("opencode"),
  ProviderDriverKind.make("pi"),
]);

export function isLocalCliDriver(driver: ProviderDriverKind): boolean {
  return LOCAL_CLI_DRIVERS.has(driver);
}

export type LocalProviderCandidate = {
  readonly instanceId: ProviderInstanceId;
  readonly name: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly supportedModes: ReadonlyArray<RuntimeMode>;
  readonly status: ServerProviderState;
  readonly availability: LocalProviderAvailability;
  /** A safe, derived reason; never copies provider text that may carry a command line. */
  readonly diagnostic: string | undefined;
  readonly canRedetect: boolean;
};

const diagnosticFor = (probe: Probe, value: LocalProviderAvailability): string | undefined => {
  switch (value) {
    case "ready":
      return undefined;
    case "login":
      return "Provider requires sign-in.";
    case "unavailable":
      if (!probe.installed) return "Provider CLI is not installed.";
      if (!probe.enabled) return "Provider is disabled.";
      return "Provider is not available.";
    case "unknown":
      return "Provider status is not yet known.";
  }
};

const projectCandidate = (
  provider: Pick<
    ServerProvider,
    | "instanceId"
    | "driver"
    | "displayName"
    | "enabled"
    | "installed"
    | "status"
    | "auth"
    | "supportedRuntimeModes"
    | "models"
  >,
): LocalProviderCandidate => {
  const probe: Probe = {
    installed: provider.installed,
    enabled: provider.enabled,
    status: provider.status,
    auth: { status: provider.auth.status },
  };
  const value = availability(probe, true);
  return {
    instanceId: provider.instanceId,
    name: provider.displayName,
    models: provider.models,
    supportedModes: provider.supportedRuntimeModes ?? [],
    status: provider.status,
    availability: value,
    diagnostic: diagnosticFor(probe, value),
    canRedetect: value === "unknown",
  };
};

export function projectLocalCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<LocalProviderCandidate> {
  return providers.filter((provider) => isLocalCliDriver(provider.driver)).map(projectCandidate);
}

/** Reads the registry snapshot once and projects local member candidates. */
export const listLocalCandidates = (
  getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>,
): Effect.Effect<ReadonlyArray<LocalProviderCandidate>> =>
  getProviders.pipe(Effect.map(projectLocalCandidates));
