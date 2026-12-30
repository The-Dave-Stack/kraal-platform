#!/usr/bin/env bash
# Clean Node-only smoke test for a packed kraalctl npm tarball.
# Installs the exact .tgz into an isolated container (docker/podman) or local
# temp prefix (--local) with zero repo node_modules mounted, then verifies the
# CLI entrypoints and bundled telemetry installer.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

mode="container"
image="${KRAAL_SMOKE_IMAGE:-node:26-slim}"
tarball_arg=""

usage() {
  cat <<'EOF'
Usage: smoke-pack.sh [OPTIONS] [tarball.tgz]

Install a packed kraalctl .tgz into a clean, isolated Node environment (no repo
node_modules) and verify kraalctl --version, krl --help, kraalctl mcp --help,
and bundled scripts/telemetry/install.sh --help.

Options:
  --local           Run in an isolated local temp prefix instead of a container
  --image <image>   Container image to use (default: node:26-slim, or $KRAAL_SMOKE_IMAGE)
  -h, --help        Show this help message

Arguments:
  tarball.tgz       Optional path to a pre-packed .tgz tarball. If omitted,
                    packs the repository into a temporary directory first.
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local)
      mode="local"
      shift
      ;;
    --image)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        printf 'Error: --image requires an image name\n' >&2
        exit 2
      fi
      image="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      printf 'Error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$tarball_arg" ]; then
        printf 'Error: unexpected extra argument: %s\n' "$1" >&2
        usage >&2
        exit 2
      fi
      tarball_arg="$1"
      shift
      ;;
  esac
done

tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

if [ -n "$tarball_arg" ]; then
  if [ ! -f "$tarball_arg" ]; then
    printf 'Error: tarball not found: %s\n' "$tarball_arg" >&2
    exit 1
  fi
  tarball_abs="$(cd "$(dirname "$tarball_arg")" && pwd)/$(basename "$tarball_arg")"
else
  if [ ! -f "$repo_root/dist/bin/kraalctl.js" ]; then
    printf 'Error: %s not found; run "pnpm build" first or pass a .tgz path\n' "$repo_root/dist/bin/kraalctl.js" >&2
    exit 1
  fi
  packed_name="$(cd "$repo_root" && npm pack --pack-destination "$tmp_dir" --silent | tail -n 1)"
  tarball_abs="$tmp_dir/$packed_name"
  if [ ! -f "$tarball_abs" ]; then
    printf 'Error: npm pack did not produce %s\n' "$tarball_abs" >&2
    exit 1
  fi
fi

verify_installed_prefix() {
  local prefix="$1"
  local pkg_dir="$prefix/lib/node_modules/kraalctl"
  local bin_dir="$prefix/bin"
  local expected_version actual_version krl_help mcp_help install_help

  export PATH="$bin_dir:$PATH"
  unset NODE_PATH

  if [ "$(command -v kraalctl)" != "$bin_dir/kraalctl" ]; then
    printf 'Error: kraalctl resolved to %s instead of %s/kraalctl\n' "$(command -v kraalctl)" "$bin_dir" >&2
    return 1
  fi
  if [ "$(command -v krl)" != "$bin_dir/krl" ]; then
    printf 'Error: krl resolved to %s instead of %s/krl\n' "$(command -v krl)" "$bin_dir" >&2
    return 1
  fi

  expected_version="$(node -p "require(process.argv[1]).version" "$pkg_dir/package.json")"
  actual_version="$(kraalctl --version)"
  if [ "$actual_version" != "$expected_version" ]; then
    printf 'Error: kraalctl --version returned "%s", expected "%s"\n' "$actual_version" "$expected_version" >&2
    return 1
  fi

  krl_help="$(krl --help)"
  for subcmd in host node agent mcp; do
    if ! printf '%s\n' "$krl_help" | grep -Eq "(^|[[:space:]])${subcmd}([[:space:]]|$)"; then
      printf 'Error: krl --help missing subcommand "%s"\n' "$subcmd" >&2
      return 1
    fi
  done

  mcp_help="$(kraalctl mcp --help)"
  if ! printf '%s\n' "$mcp_help" | grep -qi 'mcp'; then
    printf 'Error: kraalctl mcp --help output unexpected\n' >&2
    return 1
  fi

  local installer="$pkg_dir/scripts/telemetry/install.sh"
  if [ ! -x "$installer" ]; then
    printf 'Error: bundled telemetry installer is missing or not executable: %s\n' "$installer" >&2
    return 1
  fi
  install_help="$("$installer" --help)"
  if ! printf '%s\n' "$install_help" | grep -q 'Usage: install.sh'; then
    printf 'Error: bundled scripts/telemetry/install.sh --help output unexpected\n' >&2
    return 1
  fi

  printf 'Smoke verification passed (%s): kraalctl %s, krl --help, kraalctl mcp --help, scripts/telemetry/install.sh --help\n' "$mode" "$actual_version"
}

if [ "$mode" = "local" ]; then
  prefix="$tmp_dir/prefix"
  work_dir="$tmp_dir/work"
  home_dir="$tmp_dir/home"
  cache_dir="$tmp_dir/npm-cache"
  mkdir -p "$prefix" "$work_dir" "$home_dir" "$cache_dir"
  cp "$tarball_abs" "$tmp_dir/package.tgz"

  (
    cd "$work_dir"
    export HOME="$home_dir"
    export npm_config_cache="$cache_dir"
    unset NODE_PATH
    if [ -e "$work_dir/node_modules" ]; then
      printf 'Error: unexpected node_modules in isolated work dir\n' >&2
      exit 1
    fi
    npm install --global --prefix "$prefix" --no-audit --no-fund "$tmp_dir/package.tgz"
    verify_installed_prefix "$prefix"
  )
  exit 0
fi

container_bin=""
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  container_bin="docker"
elif command -v podman >/dev/null 2>&1; then
  container_bin="podman"
else
  printf 'Error: neither a working docker daemon nor podman is available. Re-run with --local for an isolated local prefix smoke test.\n' >&2
  exit 1
fi

"$container_bin" run --rm -i \
  -v "$tarball_abs:/smoke/package.tgz:ro" \
  -w /tmp \
  "$image" \
  sh -eu <<'CONTAINER_EOF'
if ! command -v bash >/dev/null 2>&1; then
  if command -v apk >/dev/null 2>&1; then
    apk add --no-cache bash >/dev/null
  else
    printf 'Error: bash is required to run bundled scripts/telemetry/install.sh\n' >&2
    exit 1
  fi
fi

if [ -e /smoke/node_modules ] || [ -e /tmp/node_modules ]; then
  printf 'Error: unexpected node_modules in clean container\n' >&2
  exit 1
fi

PREFIX="/opt/kraal-smoke"
mkdir -p "$PREFIX"
npm install --global --prefix "$PREFIX" --no-audit --no-fund /smoke/package.tgz

export PATH="$PREFIX/bin:$PATH"
unset NODE_PATH

test "$(command -v kraalctl)" = "$PREFIX/bin/kraalctl"
test "$(command -v krl)" = "$PREFIX/bin/krl"

PKG_DIR="$PREFIX/lib/node_modules/kraalctl"
EXPECTED_VERSION="$(node -p "require(process.argv[1]).version" "$PKG_DIR/package.json")"
ACTUAL_VERSION="$(kraalctl --version)"
if [ "$ACTUAL_VERSION" != "$EXPECTED_VERSION" ]; then
  printf 'Error: kraalctl --version returned "%s", expected "%s"\n' "$ACTUAL_VERSION" "$EXPECTED_VERSION" >&2
  exit 1
fi

KRL_HELP="$(krl --help)"
for subcmd in host node agent mcp; do
  if ! printf '%s\n' "$KRL_HELP" | grep -Eq "(^|[[:space:]])${subcmd}([[:space:]]|$)"; then
    printf 'Error: krl --help missing subcommand "%s"\n' "$subcmd" >&2
    exit 1
  fi
done

MCP_HELP="$(kraalctl mcp --help)"
printf '%s\n' "$MCP_HELP" | grep -qi 'mcp'

INSTALLER="$PKG_DIR/scripts/telemetry/install.sh"
test -x "$INSTALLER"
INSTALL_HELP="$("$INSTALLER" --help)"
printf '%s\n' "$INSTALL_HELP" | grep -q 'Usage: install.sh'

printf 'Smoke verification passed (container): kraalctl %s, krl --help, kraalctl mcp --help, scripts/telemetry/install.sh --help\n' "$ACTUAL_VERSION"
CONTAINER_EOF
