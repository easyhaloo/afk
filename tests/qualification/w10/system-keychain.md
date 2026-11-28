# W10 macOS system keychain

Run from the checkout root on Apple Silicon macOS with Python 3.11+, Xcode command line tools, and Node 22.16+ on `PATH`.

```sh
python3 tests/qualification/w10/system-keychain.py release/cli/afk-darwin-arm64.tar.gz
```

The runner verifies the archive against the checksum from the same trusted local build and executes the extracted CLI from a fresh temporary home. A native helper creates a private file keychain using `SecKeychainCreate` with a random in-memory password. The runner seeds a random generic password using a pipe to `security -i`. The configured `command` wrapper accepts only the expected service and account arguments and appends the absolute private keychain path before executing `/usr/bin/security`. This covers the configured-command variant of `credential.system-keychain`. The stock command uses the user's search list.

The loopback HTTPS verifier checks the exact token, method, path and query. The runner first sends a gather from `context.knowledge-base` with a direct keychain reference. It then configures `credential.enterprise` to forward the same reference. The consumer succeeds before and after updating the private keychain item. After deletion both reference paths exit 1 with `Operation credential unavailable` and zero further HTTP requests. Each gather starts a fresh CLI process. The HTTPS verifier is a test fixture. Qualification for an organization-managed credential source requires a test reference from that organization.

The JSON receipt records outcomes only. The runner compares user preference metadata before creation, after creation and after cleanup. On this host `login-keychain -d user` returned exit 1 with empty output. Its comparison covers that return state. All item operations target the private file. The temporary directory contains the complete AFK profile, keychain and TLS files and is removed at exit.

## AFK 0.2.227 CI archive

The macOS arm64 archive from `0f29c65ef3a2c87f5785131e6301feb0d3dda27a` passed all five gathers on November 29, 2026 (Asia/Shanghai). The wrapper observed five calls to the private keychain. The enterprise gathers produced 1, 1 and 0 downstream requests before rotation, after rotation and after deletion. The two credential values were absent from CLI output and settings. The isolated profile was removed, and user keychain preferences matched the baseline.

| Input or result | SHA-256 |
| --- | --- |
| macOS arm64 archive | `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef` |
| Runner | `68fbfcb8a22a4c0273d7bf1f197546fd76c1f4b8f42852bbae6ea9aed9134b2e` |
| JSON receipt | `ba159c2266bf984d2ee25de89cffe07714cfc6bc29eabd9b9c817440e2eaa4c6` |

## Earlier direct-reference replay

AFK `0.2.227` from `0f29c65ef3a2c87f5785131e6301feb0d3dda27a` passed twice on macOS 15.2 arm64. The archive SHA-256 was `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef`. Each run recorded two scoped native lookups, one valid HTTPS request before deletion, and zero requests after deletion. The private directory was removed and user keychain preferences matched the baseline. Replay the configured command with the formal archive and the authorized test keychain. Qualification of the stock command requires a dedicated account whose search list can be managed independently.
