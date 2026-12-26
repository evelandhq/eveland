import type { WorkflowWorldBuildConfig } from "./workflow-world.js";
import type { SchedulerDefinition } from "@evelandhq/agent-scheduler";

export type RuntimeCommandContext =
  | { packageManager: "pnpm"; hasLockfile: true }
  | { packageManager?: "npm"; hasLockfile: boolean };

export type ReleaseBuildInput = {
  projectId: string;
  releaseId: string;
  sourcePath: string;
  buildDir: string;
  commandContext: RuntimeCommandContext;
  /**
   * Agent environment entries of `kind: "variable"` only -- a `secret` never
   * reaches this input. See ./build-environment.ts.
   */
  buildVariables?: Readonly<Record<string, string>>;
  /** Platform-owned durable world injected only into the prepared Release. */
  workflowWorld?: WorkflowWorldBuildConfig;
  /** The Worker's daily AI Gateway model catalog, seeded into the Release before `eve build`. */
  modelCatalogCacheFile?: string;
  /** Aborts the build (the job's lease was fenced away); adapters cancel the build command. */
  signal?: AbortSignal;
};

export type ReleaseBuildResult = {
  releaseRef: string;
  log: string;
  schedulerDefinitions?: SchedulerDefinition[];
  /**
   * The workflow world release preparation actually injected into this build.
   * Absent when nothing was injected; the Release's persisted attestation is
   * derived from this, never from the worker's environment at record time.
   */
  workflowWorld?: WorkflowWorldBuildConfig;
  /**
   * Eve's discovery manifest read back from the built release. This summary is
   * informational; required scheduler definitions are validated separately and
   * fail the build when absent or corrupt.
   */
  discovery?: ReleaseDiscovery;
  /**
   * Whether release preparation injected the Model Gateway provider into this
   * build (eve 1.0 and later). Absent or false: the Release calls models
   * exactly as authored, so the gateway is neither checked at deploy nor
   * applied by a restart. Persisted with the Release.
   */
  modelGatewayProvider?: boolean;
  /**
   * The string models eve compiled (root agent and declared subagents),
   * checked against the Model Gateway before launch. Null, or absent, when
   * the build output could not be read: the check then fails rather than
   * passing an Agent it could not see.
   */
  staticModels?: StaticModels | null;
};

export type StaticModels = {
  /** Every model ID the build output names as a string, root agent first. */
  ids: string[];
  /** The agents whose model the build output does not name (eve 1.26 and later). */
  unnamed: string[];
};

export type ReleaseDiscovery = {
  /** Parsed output of the post-build `eve info --json`, shape documented by eve. */
  eveInfo: unknown;
  /** The eve version actually installed into the release, from node_modules/eve. */
  resolvedEveVersion: string | null;
  /** Post-install definitions, including mounted Extension schedules. */
  schedulerDefinitions?: SchedulerDefinition[];
  /** Static models from eve's compiled output, where the adapter reads it with discovery; null when unreadable. */
  staticModels?: StaticModels | null;
};

export type ProcessStartInput = {
  processName: string;
  releaseRef: string;
  port: number;
  env: Record<string, string>;
  commandContext: RuntimeCommandContext;
  /**
   * Durable per-project Eve sandbox session cache dir. For systemd this is the
   * worker/host path; for Docker it is the Docker daemon's host-visible path.
   * The adapter grants or mounts it read-write and exports the fixed
   * sandbox-visible EVELAND_SANDBOX_CACHE_DIR.
   */
  sandboxCacheDir: string;
  /**
   * Durable per-project agent memory root, adapter-visible like
   * sandboxCacheDir. The adapter grants (systemd) or mounts (Docker) it
   * read-write; the process-visible EVELAND_MEMORY_ROOT value itself travels
   * in `env` -- composeDeploymentEnv reserves it -- not as an adapter export.
   */
  memoryRootDir: string;
  /** Platform-owned directory mounted read-only at the fixed Agent policy path. */
  observabilityPolicyDir: string;
};

export type ProcessStartResult = {
  internalPort: number;
  log: string;
};

export type ProcessDiagnostics = {
  state: string;
  logs: string;
};

/**
 * Whether the listening socket on a deployment's loopback port is held by the
 * adapter's own process. "foreign" means another process answers on that port,
 * so any HTTP readiness probe against it would be proven by the wrong
 * responder -- the exact failure mode behind cross-project misrouting.
 */
export type PortOwnership =
  | { status: "owned" }
  | { status: "unbound" }
  | { status: "foreign"; holder: string };

/** Reads a managed process's lifecycle state, plus its pre-removal forensics. */
export type ProcessInspectionCapability = {
  inspectProcess(
    processName: string,
  ): Promise<"missing" | "starting" | "ready" | "stopped" | "failed">;
  /** Best-effort state and recent output captured before an unhealthy process is removed. */
  getProcessDiagnostics(processName: string): Promise<ProcessDiagnostics>;
};

/** Enumerates the runtime's own managed processes (orphan adoption sweeps). */
export type ProcessDirectoryCapability = {
  /** Names of currently running processes this runtime owns whose name starts with the prefix. */
  listProcesses(namePrefix: string): Promise<string[]>;
};

export type PortOwnershipCapability = {
  /** Whether the process this adapter manages is the one holding the port's listening socket. */
  verifyPortOwnership(input: { processName: string; port: number }): Promise<PortOwnership>;
};

/** Idempotent start used by scale-to-zero wakes that may race a still-live unit. */
export type IdempotentStartCapability = {
  ensureProcess(input: ProcessStartInput): Promise<ProcessStartResult>;
};

export type ReleaseRemovalCapability = {
  removeRelease(releaseRef: string): Promise<void>;
};

export type RuntimeCapabilities = ProcessInspectionCapability &
  ProcessDirectoryCapability &
  IdempotentStartCapability &
  ReleaseRemovalCapability;

export type RuntimeAdapter = {
  // Structural match for the shared RuntimeKind contract. Keeping the adapter
  // name narrow makes each deployment's persisted runtime owner unambiguous.
  readonly name: "docker" | "systemd";
  buildRelease(input: ReleaseBuildInput): Promise<ReleaseBuildResult>;
  startProcess(input: ProcessStartInput): Promise<ProcessStartResult>;
  stopProcess(processName: string): Promise<void>;
} & Partial<RuntimeCapabilities> &
  Partial<PortOwnershipCapability>;

/**
 * What every shipped adapter actually is. The factories return this type, so
 * a future runtime that skips a capability fails to compile there instead of
 * typechecking as a RuntimeAdapter and missing methods at runtime; consumers
 * keep guarding only where an intentionally partial adapter (a test fake) is
 * acceptable. Port-ownership proof stays outside the complete set because its
 * attestation source is runtime-specific -- systemd proves a unit holds the
 * loopback socket (ss + owning unit), docker proves a container publishes the
 * host port (the daemon's publish records) -- and both shipped factories
 * declare it explicitly; consumers still handle its absence for runtimes and
 * fakes that cannot attest.
 */
export type CompleteRuntimeAdapter = RuntimeAdapter & RuntimeCapabilities;

export function processSafeName(value: string): string {
  const sanitized = value.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  // A result made up of nothing but dots (".", "..", "...", ...) is a path
  // traversal segment once callers join it onto a directory (e.g.
  // resolveProjectSandboxCacheDir, which mkdir/chown -R's the result). Not
  // reachable today -- project ids are always nanoids -- but nothing about
  // this function's contract rules it out, so neutralize it here rather than
  // trust every future caller to guard against it.
  if (/^\.+$/.test(sanitized)) {
    return sanitized.replace(/\./g, "-");
  }
  return sanitized;
}
