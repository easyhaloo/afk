# W10 · sandbox.podman

This check activates the configured `sandbox.podman` plugin from the built workspace runtime. It looks up the `podman` sandbox provider, calls `create`, runs two shell commands through `startAgent` and `waitForResult`, and calls `close`. The test records the CLI version from the checkout and the exact source commit.

## Run on disposable Linux

Use an ordinary user on a dedicated Linux machine with native `/usr/bin/podman`, working rootless user namespaces and subordinate IDs, GNU tar, `ldd`, system `sh`, `sleep`, `id`, Node 22 and pnpm 10. From the checkout root run

```sh
pnpm install --frozen-lockfile
pnpm --filter @afk/runtime... build
AFK_TEST_NATIVE_PODMAN=1 pnpm exec vitest run tests/qualification/w10/podman-native.test.ts
```

The existing `CI Verification` workflow discovers the test in `Shared Packages And CLI` on its GitHub-hosted Linux runner. Elsewhere the test requires the explicit flag. A selected test fails on a missing prerequisite. A completed check prints one `AFK_PODMAN_RECEIPT` JSON record after cleanup.

## What the check measures

- `podman info` must report a local, rootless Linux engine, an OCI runtime and the two storage paths created for this run. The child process starts with an isolated home, container configuration and runtime directory. `keep-id` maps the invoking user to the product's `1000:1000` container identity.
- `podman import` creates an image in this run's private store from three local Linux executables and their shared libraries. The container has networking disabled. `podman container inspect` must show the imported image, a running container and precisely the four expected writable bind mounts with their actual host sources.
- The workspace-build check asks the live Podman sandbox to start an interactive command and requires the batch-only rejection. The Docker and Podman contract test also asserts that the rejection makes zero calls to the engine.
- The success command checks its effective UID and GID, reads a unique host input in the worktree and a matching prompt on stdin, writes the prompt back to the host and emits the input in a structured goal result. The host compares both outputs and observes exit 0. A second command emits a per-run stderr marker and exits 23. The host checks the exact `NON_ZERO_EXIT` error and its message.
- After product `close`, `podman container exists` must return 1 for the previously inspected full container ID and `podman info` must still reach the same store. The check verifies that the private store has no containers, removes its image and releases its rootless namespace.

Coverage is the configured workspace runtime's batch sandbox lifecycle. Installed CLI packaging, agent models, suspend/resume and the separate frozen tool verifier are outside this check.

## Recorded execution

[podman-native.receipt.json](podman-native.receipt.json) is the JSON emitted by the hosted `Test` step on 2026-11-19 at 19:05:14 UTC. On `linux/amd64`, rootless Podman 5.7.0 and `crun` passed the case in 6.976 seconds. The step completed successfully. The dedicated workflow was then cancelled during subsequent coverage collection.

The hosted run used public baseline `6e7e4765` (CLI 0.2.166) plus the two qualification scripts, commit `e5038e0cbf139a00a39f4f865af05de1f91164cc`. The integration patch is based on `eede753d` (CLI 0.2.168). Both commits have the same sandbox source subtree `40ec84f6a6134a3a6815f598a3125c20ebd60bdd`. On the latter baseline the runtime build, typecheck and 298 focused runtime tests passed locally. The macOS host lacked Podman. Explicit selection there failed the Linux prerequisite.

To compare the retained JSON against the original GitHub Actions job, run from the checkout root with Bash or Zsh.

```sh
set -o pipefail
gh run view 44592073226 -R easyhaloo/afk --job 135800539966 --log |
  sed -n 's/.*AFK_PODMAN_RECEIPT //p' | jq -s -e \
    --slurpfile saved tests/qualification/w10/podman-native.receipt.json '. == $saved'
```

### Interactive rejection

The [hosted Linux Test step](https://github.com/easyhaloo/afk/actions/runs/46196946590/job/141140319968) emitted the [interactive rejection receipt](podman-native-interactive.receipt.json) on 2026-11-28 at 22:45 UTC from `c3d124059dc89fdcfe088c42068a19037f671380` (CLI 0.2.189). Native rootless Podman 5.7.0 with crun on Linux amd64 rejected interactive execution, returned batch exit codes 0 and 23, and removed the sandbox on close. The coverage step repeated the test with a different container and also passed.

Compare the saved receipt with the `Test` step specifically. The coverage step emits its own receipt.

```sh
set -o pipefail
gh run view 46196946590 -R easyhaloo/afk --attempt 1 --job 141140319968 --log |
  awk -F '\t' '$2 == "Test" && sub(/^.* AFK_PODMAN_RECEIPT /, "", $3) { print $3 }' |
  jq -se --slurpfile saved tests/qualification/w10/podman-native-interactive.receipt.json '. == $saved'
```

## Installed CLI 0.2.168

The [arm64 package job](https://github.com/easyhaloo/afk/actions/runs/44595292353/job/135812047449) built the archive from `987eac6cdf353e49f4991cc7e450c629308b335a`. The [installed receipt](podman-installed-168.receipt.json) was emitted on 2026-11-19 at 19:53 UTC in a disposable Debian 13 arm64 guest running on Apple Virtualization. This host ran native Linux rootless Podman 5.4.2 with crun. The GitHub run supplied the package. The guest ran the qualification.

To replay on disposable Linux with the prerequisites above and Node 22.16+, copy `podman-native.mjs` and `podman-installed-entry.mjs` into an empty directory and run the following there as an ordinary user. The download can also be done separately on a machine with artifact access.

```sh
gh run download 44595292353 -R easyhaloo/afk -n cli-linux-arm64 -D assets
node ./podman-native.mjs --installed ./assets
```

The installed mode pins the archive and installer SHA-256, runs the installer in an isolated home and calls the installed `afk plugin serve-container --sandbox podman` from a synthetic repository. A loopback client calls `sandbox.create`, `agent.start`, `agent.wait` and `sandbox.close`. An explicitly registered test agent dispatches two deterministic shell workloads through the sandbox. The common harness independently inspects the live container, checks its four mounts, compares host input and returned bytes, and checks exits 0 and 23. After close, the service returns HTTP 404 `SANDBOX_MISSING` and the engine reports that the full container ID is absent. Each run uses a private Podman store and emits its receipt after cleanup.

The arm64 receipt covers installed CLI batch sandbox execution. The same assertions and cleanup ran on Linux x64 using the sibling release artifact.

### Hosted Linux x64

The [x64 package job](https://github.com/easyhaloo/afk/actions/runs/44595292353/job/135812047532) produced `cli-linux-x64` (artifact `14564928382`). The [dedicated qualification job](https://github.com/easyhaloo/afk/actions/runs/44606496713/job/135851471341) emitted the [x64 receipt](podman-installed-168-x64.receipt.json) on 2026-11-19 at 20:14:09 UTC. The runner used Ubuntu 24.04 x86_64, Node 22.16.0 and native rootless Podman 4.9.3 with crun. Both installed receipts cover deterministic batch shell execution. The sandbox accepts batch execution. The Cursor and Pi adapters provide batch session capture and restart for supported native sessions, covered by the [shared container contract test](../../../packages/runtime/src/infrastructure/sandbox/container/sandbox.test.ts). The workspace-build [interactive rejection receipt](podman-native-interactive.receipt.json) covers the native Linux engine. Validating agent-native batch recovery on an installed Linux target requires a separate run with the chosen agent.

The [single-job workflow](https://github.com/easyhaloo/afk/blob/efd05d19060861d2fdf8327fee2cfe70dbdaca16/.github/workflows/w10-installed-podman-x64.yml) lives on `fix/podman-installed-x64-run`. It copies both harness modules to a directory outside the checkout and runs the installed mode there. To replay on a disposable Linux x64 host, follow the installed instructions above with `-n cli-linux-x64`. To compare the retained record with the original job log, run from the checkout root with Bash or Zsh.

```sh
set -o pipefail
gh run view 44606496713 -R easyhaloo/afk --attempt 1 --job 135851471341 --log |
  sed -n 's/.*Z AFK_PODMAN_RECEIPT \({.*}\)$/\1/p' | jq -se \
    --slurpfile saved tests/qualification/w10/podman-installed-168-x64.receipt.json \
    'length == 1 and . == $saved'
```
