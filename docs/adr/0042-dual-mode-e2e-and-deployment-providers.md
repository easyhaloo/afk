# ADR-0042 — Dual-mode E2E verification and composable build/deployment providers

- **Status:** proposed
- **Date:** 2026-12-10
- **Decision Drivers:** clean test-pyramid separation between local slice UT/IT and PRD-level E2E, zero-CI overhead for locally runnable apps alongside full CI/K8s/Rancher support for complex systems, immutable digest pinning from job artifacts, snapshot-based rollback without service version endpoints, keeping production triggers human-only
- **Related:** [ADR-0017](0017-capability-profiles-and-ports.md), [ADR-0030](0030-host-capability-plugin.md), [ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md), [ADR-0041](0041-prd-entry-contract-and-slice-dor.md), [ADR-0043](0043-shared-staging-environment-leases.md)

## Context

AFK's existing `verification.provider` port (`packages/runtime/src/plugin-sdk/capabilities.ts`) binds verification strictly to a local repository checkout (`test-runner`, `static-scan`, `browser-check`), and the plugin capability set (`packages/runtime/src/plugin-sdk/profile.ts`) has no ports for CI artifact builds or environment deployments.

Under [ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md), individual slices run local TDD (UT + IT) and independent QA, then converge onto `prd/<n>` before PRD-level E2E verification runs. Projects executing under AFK differ substantially in how E2E verification can run:

1. **Monoliths or locally runnable services** can start their service and middleware dependencies inside an isolated worktree or Docker/`afk isolate` environment and run PRD E2E directly without CI builds or a shared staging cluster.
2. **Multi-repository or complex-dependency systems** must build artifacts and deploy to a shared staging environment—using heterogeneous delivery mechanisms: either a CI pipeline that already performs the deployment, or a CI build step followed by a Kubernetes or Rancher API rollout.
3. **No in-service version endpoint.** Deployed services do not expose a standard `/version` HTTP endpoint, so verifying which revision is running and capturing the pre-deploy baseline for rollback/restoration must go through the deployment platform API rather than application endpoints.
4. **Production remains manual.** Production deployment triggers are human-controlled in the team's workflow and must remain untouched in this phase.

## Decision

### 1. Enforce test-pyramid separation and dual E2E routing (`e2eMode: local | staging`)

- **Local slice execution (`executing`):** Slices run TDD, unit tests (UT), integration tests (IT), and independent QA inside local worktrees/sandboxes. Standalone non-environment "local PRD integration acceptance" is retired.
- **PRD-level E2E (`verifying_local` or `staging`):** After all slices reach `integrated` on `prd/<n>` and baseline convergence passes ([ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md)), Runtime routes by the declared `e2eMode`:

#### Mode 1: `e2eMode: local` (`verifying_local`)

Intended for monoliths and services runnable in local isolation without CI builds or shared staging leases:

1. Check out the converged `prd/<n>` branch in an isolated worktree and start local services and dependencies via declared project commands (reusing `afk isolate up` / Docker Compose / start command plus health probe).
2. Execute smoke and PRD-level E2E suites (`curl`, `playwright`, or configured E2E suite) through `verification.provider`, collecting classified evidence.
3. Unconditionally tear down local services and isolated containers (`afk isolate down` and worktree cleanup) in a cleanup handler regardless of pass or failure.
4. Route outcome: **pass** attaches the E2E report to `prd/<n> → integration line` merge requests and advances the PRD to `awaiting_merge`; **functional E2E failure** creates a rework slice (`work`) back to `executing`; **startup/dependency failure** classifies as `environment`.

#### Mode 2: `e2eMode: staging` (`awaiting_staging → staging`)

Intended for multi-service or middleware-heavy PRDs requiring shared staging ([ADR-0043](0043-shared-staging-environment-leases.md)), using composable build and deployment providers.

### 2. Split artifact building and deployment into two composable capability ports

Following [ADR-0017](0017-capability-profiles-and-ports.md) and [ADR-0030](0030-host-capability-plugin.md), introduce two capability ports configured declaratively per project and environment:

#### `build.provider`

| Operation | Contract |
|---|---|
| `build({ project, ref, sha })` | Triggers a CI build for the target ref/commit and returns `{ buildId }`. |
| `status(buildId)` | Polls build completion; on success downloads and parses a declared **CI job artifact file** (e.g., `build-artifacts.json` or `image.json`) to return `artifacts: [{ name, image, digest }]`. |

Artifacts are pinned strictly by **immutable image digest** rather than mutable tags, and the `(sha, image, digest)` binding is recorded in the audit stream.

#### `deployment.provider`

| Operation | Contract |
|---|---|
| `snapshot` (`current`) | **Mandatory before every deployment.** Calls the deployment platform API (Kubernetes, Rancher, or CI environment interface) to capture the currently running workload snapshot (images, digests, configuration refs) and persists it as the authoritative rollback and post-E2E restoration baseline. |
| `deploy({ environment, project, sha, artifacts? })` | Triggers deployment and returns `{ deploymentId }`. Pipeline-integrated recipes (`pipeline-deploy`) omit `artifacts`; split recipes (`build-then-deploy`) require digest-pinned `artifacts` from `build.provider`. |
| `status(deploymentId)` | Reports deployment progress and terminal outcome (`succeeded` / `failed` / `timed_out`) with external diagnostic links. |
| `rollback(snapshot)` | Restores target workloads to a persisted pre-deploy `snapshot` (used on deploy failure, E2E failure, interference, and mandatory post-E2E restoration per [ADR-0043](0043-shared-staging-environment-leases.md)). |

#### Initial provider adapters

| Adapter | Capabilities | Mechanism | Reused components |
|---|---|---|---|
| `ci-pipeline` | `build.provider` + `deployment.provider` | Triggers GitLab CI / GitHub Actions pipelines with typed inputs, polls terminal status, and downloads/parses CI job artifact files for digests when building. | GitLab/GitHub credentials, `credential.provider` |
| `k8s` | `deployment.provider` | Reads current Deployment/Helm image snapshot via Kubernetes API, patches digest and waits for rollout readiness, rolls back via saved snapshot. | kubeconfig / existing K8s credential model |
| `rancher` | `deployment.provider` | Reads workload image snapshot via Rancher API, updates workload image and waits for readiness, rolls back via saved snapshot. | `credential.provider` (API tokens) |
| `host-script` *(deferred)* | `deployment.provider` | Runs allowlisted deployment scripts on target hosts. | `host.connection` (JumpServer/SSH/SSM) |

#### Ordered multi-repository recipes and reverse-order rollback

A PRD spanning multiple repositories declares an ordered `recipes` array in environment configuration (for example, backend before frontend), referencing only registered provider names, typed inputs, and `credential.provider` secret references—arbitrary inline shell commands are forbidden:

1. Acquire the staging lease ([ADR-0043](0043-shared-staging-environment-leases.md)) and read/persist `snapshot` for **every** repository in the recipe before mutating any workload.
2. Execute recipes sequentially in declared order, waiting for each repository's rollout readiness before starting the next.
3. If any step fails, roll back already-updated repositories in **reverse order** to their saved pre-deploy snapshots and emit structured failure diagnostics.

### 3. Extend `verification.provider` with environment targets

Extend `VerificationRequest` to support `target: { kind: 'environment', name, baseUrl?, host? }` alongside existing worktree targets. Consistent with AFK's existing verification trust boundary, the Runtime host injects `target` from trusted environment configuration; configuration inputs cannot forge verification targets or `passed` results.

Staging verification executes three ordered layers:

1. **Readiness & platform-API digest verification:** Confirm via `deployment.provider.snapshot` (`current`) that live workloads run the exact digests produced for this PRD—requiring no `/version` endpoint inside services.
2. **Smoke checks:** Run health and basic connectivity probes.
3. **PRD-level E2E checks:** Execute cross-repository E2E suites and PRD acceptance checks (`curl`, browser, log assertions), attaching the resulting report and classified evidence to the PRD Issue and `prd/<n> → integration line` MRs.

Failures classify strictly per [ADR-0025](0025-structured-failure-diagnostics.md): unavailable staging, failed rollout, or external overwrite interference classifies as `environment` (restore snapshot, release lease, requeue to `awaiting_staging`, zero code rework); E2E functional assertion failures classify as `work` (restore snapshot, release lease, create a rework slice back to `executing`).

### 4. Production deployment remains human-only in this phase

Production release triggers and production verification are explicitly excluded from this phase. Once staging (or local) E2E passes and environments are restored/cleaned, Runtime opens `prd/<n> → integration line` merge requests with attached E2E reports and FR/AC coverage matrices and parks the PRD in `awaiting_merge`. After humans merge all integration MRs and reconciliation succeeds, the PRD reaches `delivered`; production release continues via existing human-triggered workflows. Any future addition of production smoke checks must remain read-only observation of human-triggered deploys and strictly forbid agent-triggered production deploys or automatic production rollbacks.

## Consequences

- **Right-sized verification path per project.** Locally runnable projects verify full PRD E2E rapidly without CI or staging contention; distributed systems compose CI builds and K8s/Rancher/CI deployments declaratively with digest guarantees.
- **Platform API becomes the sole version authority.** Because services expose no version endpoints, staging correctness, interference detection, and rollback depend on reliable read/write access to deployment platform APIs.
- **Schema and manifest additions.** Adding `build.provider` and `deployment.provider` extends `CORE_CAPABILITIES` and plugin manifest validation, alongside new environment-level recipe schema in configuration.

## Alternatives considered

- **Require every project to run a full CI build and deploy to shared staging for E2E.** Rejected: unnecessarily slows locally runnable monoliths and worsens shared staging queue contention.
- **Require services to implement a uniform `/version` endpoint.** Rejected: infeasible across legacy/heterogeneous services when K8s, Rancher, and CI APIs already expose authoritative deployed image digests.
- **Bundle build and deployment into one monolithic `deploy` capability.** Rejected: forces duplication when CI builds images and an orchestrator API (Kubernetes/Rancher) rolls them out.

## Validation

Acceptance of this ADR requires focused unit and integration tests covering:

1. `e2eMode: local` routing, `afk isolate` / local command startup and health probing, E2E verification evidence capture, unconditional teardown on pass and fail, and `work` vs. `environment` classification.
2. `build.provider` artifact-file parsing extracting immutable digests and rejecting mutable tags or missing artifacts.
3. `deployment.provider` mandatory pre-deploy `snapshot`, ordered multi-repository execution, reverse-order snapshot rollback when a later repository fails, and typed-input schema rejection of raw shell commands.
4. `verification.provider` environment-target injection protection, platform-API digest verification, and failure routing (`environment` requeue vs. `work` rework slice).
