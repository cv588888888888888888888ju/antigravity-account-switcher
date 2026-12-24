# antigravity-account-switcher (`agprof`)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

In-app account switcher for **Antigravity (Gemini desktop client)** on Linux — injects a "切换账号" (Switch Account) section into **Settings → Account** via CDP and swaps accounts by replacing the GNOME Keyring `refresh_token` snapshot without signing out.

在 Linux 下为 **Antigravity（Gemini 桌面客户端）** 的「设置 → 账户」页注入一键切号区块，通过 GNOME Keyring **RT（`refresh_token`）令牌直换**实现免重新登录切号，会话数据与主目录保持不变。

<p align="center">
  <img src="docs/screenshots/accounts.png" alt="注入后的「设置 → 账户」页：切换账号区块" width="760">
</p>

> [!NOTE]
> 截图均为示意：邮箱、时间、令牌大小都是占位数据（`*@example.com`），宿主页面为仿制。截图由 [`docs/screenshots/render.py`](docs/screenshots/render.py) 加载真实的 `ui/agprof-ui.js` 并 mock 掉 daemon 接口生成，UI 改版后执行 `python3 docs/screenshots/render.py` 即可重新出图（需要 `pip install playwright`）。

---

## §1 工作原理

Antigravity 在 Linux 上将主账号登录态存放在 GNOME Keyring。unified 条目是 `service=gemini`、`username=antigravity-unified`，legacy 条目是 `service=gemini`、`username=antigravity`；Antigravity 2.41.2 的 language_server 读取 unified 条目，所以 agprof 以 unified 为主、legacy 为镜像：写入时先写 unified 条目，再把同一原文镜像到 legacy 条目（best effort）。读取当前凭据时以 unified 条目为权威，仅当 unified 缺失或不可解析时才回退 legacy 条目，不再比较 `token.expiry`。`tokens/<email>.json` 保留 unified 与 legacy 两种格式（unified 快照含 `"unified": true`）。`/switch` 在改动任何状态前先刷新目标快照的过期/临期 access_token（按快照是否 `unified:true` 选择对应 OAuth client；refresh_token 与 client_secret 走 curl stdin，不进 argv/日志；失败返回 502 `refresh_failed` 且不改 keyring、不杀应用）。`/save` 把当前凭据原文保存为快照，并写入 unified 条目（legacy 镜像）。启动时不清除任何 Keyring 条目。`plugin-secrets.json` 是插件 OAuth 存储，不是主账号登录态。

本项目由 4 个轻量组件组成：

| 文件 | 角色 |
|---|---|
| `agprofd.mjs` | 本地切换守护服务（Node.js，仅监听 `127.0.0.1`，token 鉴权） |
| `inject.js` | CDP 注入器（Node.js，读取 `DevToolsActivePort` 并向账户页注入脚本） |
| `ui/agprof-ui.js` | 注入进「设置 → 账户」页的 UI 组件（保存令牌、列出账号、确认切换） |
| `agprof-boot` | `systemd --user` 单元入口，托管 `agprofd.mjs` 与 `inject.js` |
| `agprof-gui` | 桌面入口启动器，以当前 `$HOME` 和 `--remote-debugging-port=0` 启动 Antigravity |
| `agprof` | 旧版按 `$HOME` 隔离的多 profile CLI（保留供参考） |

```mermaid
sequenceDiagram
    participant U as 用户
    participant UI as 账户页区块<br/>(agprof-ui.js)
    participant D as agprofd.mjs<br/>(127.0.0.1:47831)
    participant K as GNOME Keyring
    participant A as Antigravity
    U->>UI: 点「切换」并确认
    UI->>D: POST /switch {email}
    D->>A: SIGTERM（优雅退出）
    D->>K: 写 unified 条目 → 镜像 legacy 条目
    D->>A: systemd-run --user 重新拉起
    A->>K: 读取目标条目 → 已是目标账号
```

切号流程（顺序固定）：
1. 若目标快照的 `access_token` 缺失、`expiry` 缺失/不可解析或距到期 ≤2 分钟，先用 `curl` 向 OAuth token endpoint 刷新（按 `unified` 标志选 client；失败立即返回 502 `refresh_failed`，此时不改 keyring、不杀应用）；刷新成功后更新 `tokens/<email>.json`（0600）；
2. 先把当前活动凭据原文落盘为对应账号快照，避免切走时丢失应用刷新后的令牌；
3. 通过 `pgrep -f` 定位运行中的 Antigravity 主进程，发送 `SIGTERM` 优雅退出（超时返回 `quit_timeout`，**不发送 `SIGKILL`**）；
4. 先通过 `secret-tool store` 将（可能已刷新的）目标快照原文写入 unified 条目 `username=antigravity-unified`（失败返回 500 `store_failed` 且不启动应用），再把同一原文镜像到 legacy 条目 `username=antigravity`（best effort，失败不回滚 unified）；不再清除任何 keyring 条目；
5. 使用 `systemd-run --user`（或 `setsid` 回退）独立拉起 Antigravity，避免与守护服务同 cgroup 连坐重启。

---

## §2 环境依赖

- **操作系统**：Linux（桌面会话需包含已解锁的 GNOME Keyring / `libsecret`）
- **工具**：`secret-tool`、`pgrep`、`curl`、`systemd` 用户会话（`systemctl --user`）
- **Node.js**：`>= 20`（内置 `WebSocket` 与 ESM 支持）
- **Antigravity**：启动时带有 `--remote-debugging-port=0`（可使用安装脚本生成的桌面入口启动）

---

## §3 快速安装与使用

```bash
git clone https://github.com/cv588888888888888888888ju/antigravity-account-switcher.git ~/.local/share/agprof
cd ~/.local/share/agprof

# 可选：复制并按需修改配置（如 Antigravity 安装路径、代理地址、端口）
cp config.env.example config.env
$EDITOR config.env

# 安装 systemd 用户单元与桌面入口（不会启动或杀死任何 Antigravity 进程）
./install.sh

# 启动守护服务与 CDP 注入器
systemctl --user start agprof-inject.service
```

### 日常使用

1. 使用桌面入口 **「Antigravity（agprof 多账号）」** 启动 Antigravity（或自行确保启动参数带 `--remote-debugging-port=0`）。
2. 打开 **设置 → 账户**，页面中会自动出现 **「切换账号」** 区块。
3. 首次登录某账号后，点击右上角 **「保存当前账号令牌」**，将其快照保存至 `tokens/<email>.json`（权限 `0600`）。
4. 退出当前账号并登录另一个账号，同样点击 **「保存当前账号令牌」**。
5. 之后只需点击对应邮箱旁的 **「切换」** 并确认，应用会自动优雅退出、替换令牌并重启进入目标账号。

| ① 首次使用：还没有快照 | ② 点「切换」后二次确认 | ③ 切换中，应用即将重启 |
|---|---|---|
| ![空状态](docs/screenshots/empty.png) | ![确认切换](docs/screenshots/confirm.png) | ![切换中](docs/screenshots/switching.png) |

---

## §4 HTTP API（`agprofd.mjs`）

服务仅绑定 `127.0.0.1`，默认端口 `47831`（可通过 `--port`、`AGPROF_DAEMON_PORT` 或 `daemon/port` 配置）。除 `/health` 外，所有接口均需通过 `Authorization: Bearer <token>` 或 `?token=<token>` 鉴权，共享 token 自动生成在 `daemon/token`（`0600`）。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/health` | 否 | 返回 `{ok, pid, port, version}` |
| `GET` | `/accounts` | 是 | 返回 `{ok, current, accounts: [{email, savedAt, expiry, size, current}]}`；`current` 以 unified 条目为权威，unified 缺失或不可解析时回退 legacy 条目 |
| `POST` | `/save` | 是 | 读取当前凭据原文并保存为 `tokens/<email>.json`（`0600`，保留 `unified:true`），写入 unified 条目，再镜像到 legacy 条目 |
| `POST` | `/switch` | 是 | body `{"email":"<目标邮箱>"}`；先刷新目标快照（失败 502）→ 保存当前快照 → 退出应用 → 写 unified 条目 → 镜像 legacy 条目 → 重启 |
| `GET` | `/profiles` | 是 | Legacy 保留：读取 `profiles.tsv` 隔离配置 |
| `POST` | `/stop` | 是 | Legacy 保留：停止旧版 active profile 实例 |

`/switch` 常见错误响应：
- `400 missing_email`：请求未提供 `email`
- `400 no_token`：目标邮箱没有对应的令牌快照或缺少 `refresh_token`
- `409 already_current`：目标邮箱已是当前登录账号
- `409 switch_in_progress`：已有切换任务在执行中
- `502 refresh_failed`：目标快照刷新失败（`detail` 只含 `http_<status>` / `network_error` / `invalid_response` / `write_failed` / `no_refresh_token` / `oauth_client_not_configured`，不含令牌）；不改 keyring/快照、不杀应用
- **令牌刷新凭据配置**：仓库不包含 OAuth 客户端凭据；自动刷新需要从 Antigravity 2.41.2 客户端取得并在 `config.env`（或环境变量）设置 `AGPROF_OAUTH_UNIFIED_CLIENT_ID`、`AGPROF_OAUTH_UNIFIED_CLIENT_SECRET`、`AGPROF_OAUTH_LEGACY_CLIENT_ID`、`AGPROF_OAUTH_LEGACY_CLIENT_SECRET`。未配置时 `access_token` 未过期的快照仍可正常切换，过期快照返回 502 `oauth_client_not_configured`。
- `500 quit_timeout` / `store_failed` / `launch_failed`：退出超时 / 写入 unified 凭据失败 / 启动失败

---

## §5 注入与页面匹配说明

`inject.js` 只连接 `http://127.0.0.1` 或 `https://127.0.0.1` 的 loopback 页面 target（忽略 `data:` / `file:` 等协议），并优先匹配标题包含 `Antigravity` 的页面。

`ui/agprof-ui.js` 优先通过「退出登录 / Sign out」按钮定位账户卡片，再回退到包含 `Account` / `账户` 的 `h2` 标题节点；如果当前页面未打开账户页，区块会暂时挂载到隐藏节点 `#agprof-fallback-host`，等待 React 懒挂载完成后自动迁入。

---

## §6 安全说明

- **仅限本机回环**：`agprofd.mjs` 只监听 `127.0.0.1`，所有状态读写接口均受随机 24 字节 hex token 保护。
- **最小权限落盘**：`daemon/`、`run/`、`tokens/`、`unified-backups/` 目录权限为 `0700`，`daemon/token`、`tokens/*.json` 与 `unified-backups/*.json` 文件权限为 `0600`。
- **不打印凭据**：`access_token` / `refresh_token` 写 keyring 时仅通过 stdin 传递给 `secret-tool`；令牌刷新时 `refresh_token` / `client_secret` 仅通过 stdin 作为 curl 表单体，不会出现在命令行参数、日志或接口返回值中。
- **请勿提交运行态文件**：`.gitignore` 已默认排除 `tokens/`、`daemon/`、`config.env`、`profiles/`、`run/`、`logs/`、`backups/`、`unified-backups/` 等目录与文件。
- **优雅退出**：切号时仅向目标进程发送 `SIGTERM`，超时放弃且不写入 keyring，避免损坏登录态或引发强杀。

---

## §7 卸载

```bash
~/.local/share/agprof/uninstall.sh
```

`uninstall.sh` 会：
1. 停止并禁用 `agprof-inject.service`，删除 unit 文件与桌面入口；
2. 终止本工具自身的 `agprofd.mjs` 与 `inject.js` 进程（不触碰 Antigravity 主进程）；
3. **不直接删除**项目根目录，而是整棵移动至 `${AGPROF_BACKUP_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/agprof-backups}/<时间戳>-agprof-uninstall/`。

---

## §8 已知限制

- 仅在 Linux + GNOME Keyring + Antigravity Electron/Chromium 环境下验证；客户端升级后如果账户页 DOM 结构变化，UI 锚点可能需同步调整（未命中时降级至隐藏 fallback 节点，不影响客户端使用）。
- 2.41.2 的 language_server 读取 unified 条目：`/save` 与 `/switch` 总是把可用凭据写入 unified 条目并镜像 legacy 条目；读取以 unified 条目为权威，缺失或不可解析时才回退 legacy 条目。unified 格式快照仍受支持（`unified: true` 决定刷新时选用哪个 OAuth client）。`/switch` 会自动刷新已过期/临期的 `access_token`；刷新失败必须先在面板上重新登录该账号并保存新快照。测试可用 `AGPROF_OAUTH_TOKEN_URL` 或 `config.env` 同名键覆盖 OAuth endpoint。
- 若 Antigravity 未带 `--remote-debugging-port=0` 启动，`inject.js` 无法建立 CDP 连接。
- `agprof` CLI 保留了旧版按 `$HOME` 隔离的多 profile 实现，与当前的 RT 令牌直换模型独立共存。

---

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)
