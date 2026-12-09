#!/usr/bin/env bash
set -euo pipefail

SOURCE_IMAGE="${SOURCE_IMAGE:-pigx-sandbox:dsh-local}"
TARGET_IMAGE="${TARGET_IMAGE:-registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:dsh-20261209}"
script_dir="$(cd "$(dirname "$0")" && pwd)"

usage() {
  cat <<'EOF'
Usage: build-dsh-slim.sh [SOURCE_IMAGE [TARGET_IMAGE]]

Build a slimmer local PIGX dsh sandbox image by stripping unused caches and
disabled runtime directories directly from image layers using Python 3.

Environment variables:
  SOURCE_IMAGE  Source local Docker image (default: pigx-sandbox:dsh-local)
  TARGET_IMAGE  Target local Docker image (default: registry.cn-hangzhou.aliyuncs.com/vipmaxpro/sandbox:dsh-20261209)
  TMPDIR        Directory for temporary image archives
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ $# -ge 1 ]]; then
  SOURCE_IMAGE="$1"
fi
if [[ $# -ge 2 ]]; then
  TARGET_IMAGE="$2"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker not found in PATH" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 not found in PATH" >&2
  exit 1
fi

if ! docker image inspect "$SOURCE_IMAGE" >/dev/null 2>&1; then
  echo "error: source image not found locally: $SOURCE_IMAGE" >&2
  exit 1
fi

workdir="$(mktemp -d "${TMPDIR:-/tmp}/pigx-dsh-slim-build.XXXXXX")"
cleanup() {
  rm -rf "$workdir"
}
trap cleanup EXIT

helper="$script_dir/slim-layers.py"
# Inspect the merged filesystem so a standalone .pyc in the final image survives.
echo "[1/3] Finding source-backed Python bytecode in $SOURCE_IMAGE..."
docker run --rm -i --platform linux/amd64 --network none --entrypoint python3 "$SOURCE_IMAGE" -IB - \
  < "$helper" > "$workdir/bytecode.json"
echo "[2/3] Saving image layers..."
docker image save -o "$workdir/source.tar" "$SOURCE_IMAGE"

# Match the installed directory behind /opt/nodejs/22.
node22=/opt/fnm/node-versions/v22.23.0/installation
packages="$node22/lib/node_modules"
strip_paths=( \
  /opt/fnm/node-versions/{v20.20.2,v24.17.0} /opt/nodejs/{20,24} \
  /usr/local/bin/{node,npm,npx}{20,24} \
  "$packages"/{bun,@openai/codex,agent-browser,@agent-infra/mcp-server-browser,chrome-devtools-mcp} \
  "$node22"/bin/{bun,bunx,codex,agent-browser,agent-browser-real,mcp-server-browser,chrome-devtools-mcp} \
  /usr/local/bin/{bun,bunx,opencode,codex,agent-browser,agent-browser-real,mcp-server-browser,chrome-devtools-mcp} \
  /usr/local/bin/{chromium,chromium-browser,chromium-browser-stable} \
  /opt/python3.12/lib/python3.12/site-packages/{playwright,playwright-1.60.0.dist-info} \
  /opt/python3.12/bin/playwright \
  /usr/local/go \
  /opt/python3.12/{share/jupyter/lab,lib/python3.12/site-packages/jupyterlab}/static \
  /root/.npm/_cacache \
  /root/.cache/pip \
  /opt/browser \
  /usr/local/code-server-4.104.0 \
  /opt/repl-servers/nodejs \
  /usr/bin/code-server \
  /usr/local/bin/browser \
  /etc/alternatives/browser \
  /etc/alternatives/gnome-www-browser \
  /etc/alternatives/x-www-browser \
  /usr/bin/gnome-www-browser \
  /usr/bin/x-www-browser
)

echo "[3/3] Filtering layers and loading $TARGET_IMAGE..."
TMPDIR="$workdir" python3 "$helper" "$workdir/source.tar" "$TARGET_IMAGE" \
  "$workdir/bytecode.json" "${strip_paths[@]}" | docker image load
echo "Done: built $TARGET_IMAGE from $SOURCE_IMAGE"
