#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TOOLS="$ROOT/.tools"
mkdir -p "$TOOLS"

if [ -x "$TOOLS/node/bin/node" ]; then
  exit 0
fi

OS=$(uname -s)
ARCH=$(uname -m)
case "$OS-$ARCH" in
  Darwin-arm64) NODE_PKG=node-v22.24.0-darwin-arm64.tar.gz ;;
  Darwin-x86_64) NODE_PKG=node-v22.24.0-darwin-x64.tar.gz ;;
  Linux-x86_64) NODE_PKG=node-v22.24.0-linux-x64.tar.gz ;;
  Linux-aarch64|Linux-arm64) NODE_PKG=node-v22.24.0-linux-arm64.tar.gz ;;
  *)
    echo "这个脚本不支持 $OS $ARCH。Windows 请运行 scripts/setup-tools.ps1" >&2
    exit 1
    ;;
esac

STAGE="$TOOLS/stage"
mkdir -p "$STAGE"
echo "正在下载 Node.js v22.24.0 ..."
curl -fL --retry 3 -o "$STAGE/node.tar.gz" "https://nodejs.org/dist/v22.24.0/$NODE_PKG"
tar -xzf "$STAGE/node.tar.gz" -C "$STAGE"
rm -rf "$TOOLS/node"
ln -s "$STAGE"/node-v22.24.0-* "$TOOLS/node"
echo "Node.js 已就绪：$TOOLS/node/bin/node"
