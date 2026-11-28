#!/bin/bash
set -euo pipefail
root=$1
cli=$root/profile/afk
export W10_ROOT=$root W10_IMAGE=sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
export PATH="$root/bin:/usr/bin:/bin"
fixture_home=$root/home
export DOCKER_CONFIG="$fixture_home/.docker" AFK_SANDBOX_IMAGE=$W10_IMAGE
cd "$root"
mkdir -p bin home/.docker workspace/checkout
chmod 711 "$root"
chmod 755 workspace workspace/checkout
chmod 700 home
sha256sum -c afk-linux-arm64.tar.gz.sha256 >&2
test "$(sha256sum afk-linux-arm64.tar.gz | cut -d' ' -f1)" = 2f9da4f6952bd7ee3da2b9b03100cece263a59b2c5be3b64317649f1d1bf7628
package=$(dirname "$(dirname "$(readlink -f "$cli")")")
for module in dist/index.js dist/commands/plugin.js; do
  tar -xOf afk-linux-arm64.tar.gz "afk/$module" | cmp - "$package/$module"
done
for module in remote-container-server.js container/cli-provider.js; do
  file=$(realpath "$package/node_modules/@afk/runtime/dist/infrastructure/sandbox/$module")
  tar -xOf afk-linux-arm64.tar.gz "afk/${file#"$package/"}" | cmp - "$file"
done
/usr/bin/docker --host unix:///var/run/docker.sock image inspect "$W10_IMAGE" --format '{{.Id}} {{.Os}}/{{.Architecture}}' >&2
/usr/bin/docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' >&2
node --version >&2
test "$("$cli" --version)" = 0.2.227
cat > bin/docker <<'DOCKER'
#!/bin/sh
set -eu
operation=$1
shift
engine() { exec /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
case "$operation" in
  version) engine version "$@" ;;
  run)
    test ! -e "$W10_ROOT/container.id"
    found=0
    for arg; do test "$arg" != "$W10_IMAGE" || found=1; done
    test "$found" = 1
    engine run --network=none --pull=never --label "afk.w10.remote=${W10_ROOT##*/}" --cidfile "$W10_ROOT/container.id" "$@" ;;
  kill|rm)
    owned=$(cat "$W10_ROOT/container.id")
    test "${#owned}" = 64
    found=0
    for arg; do test "$arg" != "$owned" || found=1; done
    test "$found" = 1
    engine "$operation" "$@" ;;
  *) exit 91 ;;
esac
DOCKER
chmod 700 bin/docker
git -C workspace init -q
env HOME="$fixture_home" "$cli" plugin enable sandbox.docker >&2
read -r W10_TOKEN
export W10_TOKEN
printf "%s\n" "$$" > "$root/service.pid"
exec env HOME="$fixture_home" "$cli" plugin serve-container --repository "$root/workspace" --workspace-root "$root/workspace" --sandbox docker --agent claude-code --port 0 --token-env W10_TOKEN
