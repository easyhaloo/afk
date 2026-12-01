/**
 * Container provider types — engine-agnostic abstraction over Docker/Podman
 * for the container sandbox (docs/architecture/execution.md §6).
 *
 * ContainerProvider runs ONE long-lived container per workflow. Each
 * context handoff restarts the Agent process inside the same container
 * (preserves deps + cache, keeps generation boundary clean). The container
 * is bind-mounted from the host worktree at /workspace; AFK control files
 * are written to /afk/{session,result}.
 *
 * The provider exposes the smallest surface needed by ContainerSandbox:
 *   create()      — docker run with validated mounts + env allowlist
 *   exec()        — docker exec with the captured exec_id (for streaming
 *                   and interrupt targeting)
 *   killExec()    — interrupt a specific exec (SIGINT / SIGTERM / SIGKILL)
 *   killContainer() — force-stop the container
 *   remove()      — docker rm -f
 *   inspect()     — running state, PID, mount verification
 *
 * Providers MUST validate every volume mount and every env var before
 * passing them to the engine. The design forbids mounting ~/.ssh, ~/.aws,
 * the docker socket, or sibling repos; the allowlist is enforced here.
 */

export type ContainerEngine = 'docker' | 'podman';

export type ContainerStatus = 'created' | 'running' | 'exited' | 'dead' | 'unknown';

/** Options for ContainerProvider.create(). */
export interface ContainerCreateOptions {
  /** Image to run (e.g. 'alpine:3.20', 'node:20-slim'). */
  image: string;
  /** Container name — used by exec/kill/rm. Must be unique per workflow. */
  name: string;
  /** UID:GID to run as — non-root is mandatory per the design. */
  user: string;
  /** Bind mounts (host path -> container path). Validated against allowlist. */
  mounts: ContainerMount[];
  /** Env vars to inject — names validated against EnvVarAllowlist. */
  env: Record<string, string>;
  /** Command to run as PID 1 (e.g. ['sleep', 'infinity']). */
  command: string[];
  /** Drop ALL Linux capabilities then add only what's needed. */
  dropCapabilities?: string[];
  /** Read-only root filesystem (best practice for untrusted code). */
  readOnlyRoot?: boolean;
  /** Working directory inside the container. */
  workdir?: string;
}

/** Single bind mount, with optional read-only flag. */
export interface ContainerMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

/** Result of create(). Holds the identifiers needed by all subsequent calls. */
export interface ContainerHandle {
  id: string;
  name: string;
  /** Engine that owns this container (docker/podman). */
  engine: ContainerEngine;
  /** Initial exec_id returned by `docker exec` of the PID-1 command, if any. */
  execId?: string;
}

/** Options for exec(). */
export interface ContainerExecOptions {
  containerId: string;
  command: string[];
  env?: Record<string, string>;
  /** Optional stdin supplied to the in-container command. */
  stdin?: string;
  /** If true, return a stream handle instead of waiting for completion. */
  detach?: boolean;
  /** Working directory inside the container. */
  workdir?: string;
}

/** Result of exec(). */
export interface ContainerExecResult {
  /** Engine-assigned exec_id — used to kill a specific exec instance. */
  execId: string;
  /** Exit code (only present when wait=true). */
  exitCode?: number;
  /** Captured stdout (when not streaming). */
  stdout?: string;
  /** Captured stderr (when not streaming). */
  stderr?: string;
}

/** Inspection result. */
export interface ContainerInspectInfo {
  id: string;
  name: string;
  status: ContainerStatus;
  pid?: number;
  /** Mount table — verifies that the bind mounts we requested actually landed. */
  mounts?: Array<{ source: string; destination: string; readOnly: boolean }>;
}

/** Errors thrown by container providers. */
export class ContainerError extends Error {
  constructor(message: string, public readonly engine: ContainerEngine, public readonly cause?: unknown) {
    super(`[${engine}] ${message}`);
    this.name = 'ContainerError';
  }
}

/**
 * Engine-agnostic container provider. Concrete implementations live in
 * docker.ts and podman.ts; both share the same CLI flag surface for run,
 * exec, kill, rm so the implementations are mostly one-liners.
 */
export interface ContainerProvider {
  readonly engine: ContainerEngine;
  readonly binary: string;

  readonly frozen?: FrozenContainerOperations;

  /** True if the binary is on PATH and the daemon/rootless state is usable. */
  isAvailable(): Promise<boolean>;

  /** Run a long-lived container; returns identifiers needed by subsequent calls. */
  create(options: ContainerCreateOptions): Promise<ContainerHandle>;

  /** Run a command inside a running container. */
  exec(options: ContainerExecOptions): Promise<ContainerExecResult>;

  /** Send a signal to a specific exec (graceful interrupt path). */
  killExec(execId: string, signal?: string): Promise<void>;

  /** Force-stop the container (last-resort cleanup). */
  killContainer(containerId: string, signal?: string): Promise<void>;

  /** Remove the container. Idempotent — ENOENT is silently swallowed. */
  remove(containerId: string, force?: boolean): Promise<void>;

  /** Read container state + mount table. */
  inspect(containerId: string): Promise<ContainerInspectInfo>;
}

export const FROZEN_EXECUTION_MAX_MS = 120_000;
export const FROZEN_CONTROL_OBSERVATION_MS = 5_000;

export interface FrozenCommandOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

export interface FrozenContainerInspection {
  readonly id: string;
  readonly imageId: string;
  readonly operationId: string;
  readonly name: string;
  readonly status: string;
  readonly exitCode: number;
  readonly user: string;
  readonly readOnlyRoot: boolean;
  readonly network: string;
  readonly capDrop: readonly string[];
  readonly securityOptions: readonly string[];
  readonly privileged: boolean;
  readonly pidMode: string;
  readonly ipcMode: string;
  readonly binds: readonly string[];
  readonly mounts: readonly { readonly type: string; readonly destination: string }[];
  readonly tmpfs: Readonly<{ [path: string]: string }>;
  readonly memory: number;
  readonly memorySwap: number;
  readonly nanoCpus: number;
  readonly pidsLimit: number;
  readonly entrypoint: readonly string[];
  readonly command: readonly string[];
  readonly workdir: string;
}

export interface FrozenContainerOperations {
  buildFrozenImage(operationId: string, baseImageId: string, context: Buffer, options: FrozenCommandOptions): Promise<string>;
  createFrozenContainer(operationId: string, imageId: string, argv: readonly string[], options: FrozenCommandOptions): Promise<string>;
  inspectFrozenContainer(containerId: string, options: FrozenCommandOptions): Promise<FrozenContainerInspection>;
  startFrozenContainer(containerId: string, options: FrozenCommandOptions): Promise<{ stdout: string; stderr: string; code: number }>;
  killFrozenContainer?(operationId: string, containerId: string, options: FrozenCommandOptions): Promise<void | 'already-exited'>;
  cleanupFrozenOperation(operationId: string, options: FrozenCommandOptions): Promise<void>;
}

export interface FrozenScratchResource {
  readonly id: string;
  readonly path: string;
}

export interface FrozenScratchSnapshot {
  readonly sampledMs: number;
  readonly processState: 'not-started' | 'exited';
  readonly quiescenceConfirmed: true;
  readonly stateDigest: string;
  readonly resources: readonly (FrozenScratchResource & {
    readonly present: boolean;
    readonly size: number;
    readonly digest: string | null;
    readonly bytes: string | null;
  })[];
}

export interface FrozenScratchAssertion extends FrozenScratchResource {
  readonly bytes: string | null;
}

export interface FrozenScratchReturnAssertion {
  readonly exitCode: number;
  readonly signal: null;
  readonly stdoutHex: string;
  readonly stderrHex: string;
}

export interface FrozenScratchRecoveryRequest {
  readonly callInput: string;
  readonly requireEffectHistory: boolean;
  readonly assertions: {
    readonly fault: readonly FrozenScratchAssertion[];
    readonly recovered: readonly FrozenScratchAssertion[];
    readonly replayed: readonly FrozenScratchAssertion[];
  };
  readonly returnAssertions?: {
    readonly fault: FrozenScratchReturnAssertion;
    readonly recovery: FrozenScratchReturnAssertion;
    readonly replay: FrozenScratchReturnAssertion;
  };
}

export interface FrozenScratchRecoveryEvidence {
  readonly revision: 'linux-native-scratch-recovery-v2';
  readonly helperRevision: 'linux-native-scratch-recovery-v1';
  readonly contractRevision: 'bounded-recovery-return-state-v1';
  readonly contractDigest: string;
  readonly phases: readonly (Omit<FrozenScratchEvidence, 'recovery' | 'baselineFailure'> & {
    readonly phase: 'fault' | 'recovery' | 'replay';
    readonly ordinal: number;
    readonly invocationId: string;
    readonly stdoutHex: string;
    readonly stderrHex: string;
  })[];
  readonly boundaries: {
    readonly initial: FrozenScratchSnapshot;
    readonly fault: FrozenScratchSnapshot;
    readonly recovered: FrozenScratchSnapshot;
    readonly replayed: FrozenScratchSnapshot;
  };
  readonly assertionsDigest: string;
  readonly assertionsMatched: true;
  readonly returnAssertionsMatched: boolean;
  readonly terminalStateIdempotent: true;
  readonly trajectoryCoverage: 'observed-phase-boundaries';
  readonly replayBehaviorCoverage: 'not-observed' | 'observed-phase-returns';
  readonly historyCoverage: 'not-observed';
  readonly qualification: 'unsupported-replay-behavior' | 'unsupported-effect-history' | 'qualified-bounded-returns-and-state';
}

export interface FrozenScratchEvidence {
  readonly revision: 'linux-native-scratch-v1';
  readonly operationId: string;
  readonly containerId: string;
  readonly inputDigest: string;
  readonly helperDigest: string;
  readonly artifactDigest: string;
  readonly callInputDigest: string;
  readonly argvDigest: string;
  readonly candidateVersion: 'original' | 'proposed';
  readonly invocation: {
    readonly pid: number;
    readonly startedIdentity: string;
    readonly execConfirmed: true;
    readonly startedMs: number;
    readonly finishedMs: number;
    readonly exitCode: number | null;
    readonly signal: number | null;
  };
  readonly initial: FrozenScratchSnapshot;
  readonly final: FrozenScratchSnapshot;
  readonly historyCoverage: 'not-observed';
  readonly recovery?: FrozenScratchRecoveryEvidence;
  readonly baselineFailure?: FrozenScratchBaselineFailure;
}

export interface FrozenScratchBaselineFailure {
  readonly revision: 'bounded-original-mismatch-v1';
  readonly helperRevision: 'linux-native-original-exit-v1' | 'linux-native-scratch-recovery-v1';
  readonly contractDigest: string;
  readonly phases: FrozenScratchRecoveryEvidence['phases'];
  readonly failedPhase: 'fault' | 'recovery' | 'replay';
  readonly reason: 'exit-code' | 'phase-output' | 'checkpoint';
}
