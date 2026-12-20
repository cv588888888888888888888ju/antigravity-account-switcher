#!/usr/bin/env bash
# agprof uninstall.sh — 卸载
# 契约：README.md §6。
# 绝不删除：整棵 $ROOT 移进备份区（README §6.3）。绝不碰 Antigravity 进程。
set -uo pipefail
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
ROOT="$(cd "$(dirname "$SELF")" && pwd)"
PREFIX="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$PREFIX/agprof-inject.service"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP="$APP_DIR/agprof.desktop"
BACKUP_ROOT="${AGPROF_BACKUP_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/agprof-backups}"

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die()  { printf 'uninstall.sh: %s\n' "$*" >&2; exit 1; }

FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    -h|--help) say "用法：uninstall.sh [--force]"; exit 0 ;;
    *) die "未知参数 '$1'" ;;
  esac
done

step "1/5 停止并禁用自启单元"
if systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user disable --now agprof-inject.service >/dev/null 2>&1 || true
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  say "已 disable --now agprof-inject.service"
else
  say "没有可用的 systemd 用户会话，跳过（单元文件仍会被删除）"
fi
[ -f "$UNIT" ] && /usr/bin/rm -f "$UNIT" && say "已删除 $UNIT"

step "2/5 删除桌面入口"
[ -f "$DESKTOP" ] && /usr/bin/rm -f "$DESKTOP" && say "已删除 $DESKTOP"

step "3/5 收掉本任务自己的后台进程（不碰 Antigravity）"
for p in $(pgrep -f "$ROOT/agprofd.mjs" 2>/dev/null); do kill "$p" 2>/dev/null || true; done
for p in $(pgrep -f "$ROOT/inject.js" 2>/dev/null); do kill "$p" 2>/dev/null || true; done
say "已停 agprofd / inject.js（如有）"

step "4/5 检查是否有 agprof 起的账号实例"
RUNNING=""
if [ -d "$ROOT/run" ]; then
  for f in "$ROOT"/run/*.json; do
    [ -e "$f" ] || continue
    n="$(basename "$f" .json)"
    p="$(sed -n 's/.*"pid":[[:space:]]*\([0-9]\+\).*/\1/p' "$f" | head -1)"
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then RUNNING="$RUNNING $n"; fi
  done
fi
if [ -n "$RUNNING" ]; then
  if [ "$FORCE" = 1 ]; then
    say "仍有实例在跑：$RUNNING（--force，继续）"
  else
    say "仍有 agprof 实例在跑：$RUNNING"
    die "先停掉它们（agprof stop <name>），或加 --force"
  fi
fi

step "5/5 把整棵根目录移进备份区（绝不删除）"
if [ ! -d "$ROOT" ]; then
  say "根目录不存在，跳过"
else
  TS="$(date +%Y%m%d-%H%M%S)"
  DEST="$BACKUP_ROOT/${TS}-agprof-uninstall"
  mkdir -p "$DEST" || die "无法创建备份区 $DEST"
  mv "$ROOT" "$DEST/" || die "移动失败"
  say "已移入：$DEST/$(basename "$ROOT")"
fi

step "残留自检"
left_path=0; [ -e "$ROOT" ] && left_path=1
left_units="$(systemctl --user list-unit-files 2>/dev/null | grep -c agprof || true)"
say "path_exists=$left_path  unit_files=$(printf '%s' "$left_units" | tr -d ' ')"
[ "$left_path" = 0 ] && say "OK：$ROOT 已不存在"
