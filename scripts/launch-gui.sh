#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
if ! command -v zenity >/dev/null 2>&1; then
  echo "需要 zenity 才能弹出选择窗口" >&2
  exit 1
fi
choice=$(zenity --list --title="需求交付" --text="请选择" --column="操作" "启动" "停止" "取消" || true)
case "$choice" in
  启动) sh "$ROOT/scripts/service.sh" start ;;
  停止) sh "$ROOT/scripts/service.sh" stop ;;
esac
