#!/usr/bin/env bash
# agprof install.sh — 安装/升级
# 契约：README.md §6。
# 硬约束：本脚本只写文件 + enable 单元，绝不启动 / 杀 / 重启任何 Antigravity 实例。
set -uo pipefail
SELF="$(readlink -f "${BASH_SOURCE[0]}")"
ROOT="$(cd "$(dirname "$SELF")" && pwd)"
PREFIX="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$PREFIX/agprof-inject.service"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP="$APP_DIR/agprof.desktop"
DAEMON_PORT="${AGPROF_DAEMON_PORT:-47831}"
STAMP="$ROOT/install.stamp"

say()  { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
die()  { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

step "1/6 预检"
for f in agprof agprofd.mjs inject.js agprof-boot agprof-gui ui/agprof-ui.js; do
  [ -f "$ROOT/$f" ] || die "缺少 $ROOT/$f"
done
command -v node >/dev/null 2>&1 || die "找不到 node（需要 ≥ 20）"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] 2>/dev/null || die "node 版本过低：$(node -v)"
say "node $(node -v)  root $ROOT"

step "2/6 目录与共享 token"
mkdir -p "$ROOT"/{profiles,run,daemon,logs,backups,ui,tokens}
chmod 700 "$ROOT/daemon" "$ROOT/run" "$ROOT/tokens" 2>/dev/null || true
if [ ! -s "$ROOT/daemon/token" ]; then
  ( umask 077; head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$ROOT/daemon/token" )
  say "已生成共享 token：$ROOT/daemon/token"
else
  say "沿用已有 token：$ROOT/daemon/token"
fi
chmod 600 "$ROOT/daemon/token" 2>/dev/null || true

if [ ! -f "$ROOT/config.env" ]; then
  cat > "$ROOT/config.env" <<EOF
# agprof 配置（install.sh 首次生成；改这里即可，无需重装）
AGPROF_BIN=${AGPROF_BIN:-$HOME/.local/opt/antigravity/antigravity}
# 如需通过代理启动 Antigravity，取消注释并填入地址（例如 http://127.0.0.1:7890）
AGPROF_PROXY=${AGPROF_PROXY:-}
AGPROF_DAEMON_PORT=$DAEMON_PORT
EOF
  say "已写默认配置：$ROOT/config.env"
else
  say "保留已有配置：$ROOT/config.env"
fi

step "3/6 可执行权限"
chmod 755 "$ROOT/agprof" "$ROOT/agprofd.mjs" "$ROOT/inject.js" \
          "$ROOT/agprof-boot" "$ROOT/agprof-gui" "$ROOT/install.sh" "$ROOT/uninstall.sh" 2>/dev/null || true
chmod 644 "$ROOT/ui/agprof-ui.js" 2>/dev/null || true
say "ok"

step "4/6 systemd 用户单元"
mkdir -p "$PREFIX"
cat > "$UNIT" <<EOF
[Unit]
Description=agprof 账户界面注入 + 本地切换服务
Documentation=file://$ROOT/README.md
After=graphical-session-pre.target
PartOf=graphical-session.target

[Service]
Type=simple
Environment=AGPROF_ROOT=$ROOT
Environment=AGPROF_DAEMON_PORT=$DAEMON_PORT
ExecStart=$ROOT/agprof-boot
Restart=always
RestartSec=3
# 退出时连带收掉 agprofd 与注入器
KillMode=control-group
TimeoutStopSec=5

[Install]
WantedBy=default.target
EOF
say "已写 $UNIT"

step "5/6 桌面入口"
mkdir -p "$APP_DIR"
cat > "$DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=Antigravity（agprof 多账号）
GenericName=Antigravity
Comment=带「设置 → 账户 → 切换账号」区块的 Antigravity；切号走 RT 令牌直换
Exec=$ROOT/agprof-gui
Icon=antigravity
Terminal=false
Categories=Development;
StartupNotify=true
StartupWMClass=antigravity
EOF
chmod 644 "$DESKTOP"
say "已写 $DESKTOP"

step "6/6 启用单元（不启动）"
if ! systemctl --user show-environment >/dev/null 2>&1; then
  say "警告：当前环境没有可用的 systemd 用户会话；单元文件已写好，登录桌面后执行："
  say "  systemctl --user daemon-reload && systemctl --user enable agprof-inject.service"
else
  systemctl --user daemon-reload
  systemctl --user enable agprof-inject.service >/dev/null 2>&1 || die "enable 失败"
  say "is-enabled = $(systemctl --user is-enabled agprof-inject.service 2>/dev/null)"
fi

date '+%Y-%m-%dT%H:%M:%S%z' > "$STAMP"

cat <<EOF

安装完成（没有启动任何进程，--now 未使用）。
  根目录      $ROOT
  单元        $UNIT
  桌面入口    $DESKTOP
  安装时间戳  $STAMP

下一步（都是人的动作，install.sh 不代劳）：
  1. 现在就想用：退出正在运行的 Antigravity，再从「Antigravity（agprof 多账号）」图标启动。
  2. 或等下次登录：单元已 enable，开机后自动起注入器与服务。
  3. 核对身份：$ROOT/agprof whoami
  4. 卸载：$ROOT/uninstall.sh
EOF
