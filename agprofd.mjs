#!/usr/bin/env node
/**
 * agprofd — agprof 的本地切换服务
 * 契约：README.md §4（端点、鉴权、端口文件）
 * 只监听 127.0.0.1；所有写操作要求共享 token。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const ROOT = opt('--root', process.env.AGPROF_ROOT || path.dirname(new URL(import.meta.url).pathname));
const AGPROF = path.join(ROOT, 'agprof');
const DAEMON_DIR = path.join(ROOT, 'daemon');
const PORT_FILE = path.join(DAEMON_DIR, 'port');
const TOKEN_FILE = path.join(DAEMON_DIR, 'token');
const LOG_DIR = path.join(ROOT, 'logs');

fs.mkdirSync(DAEMON_DIR, { recursive: true, mode: 0o700 });

function readToken() {
  if (fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = readToken();

function registry() {
  const file = path.join(ROOT, 'profiles.tsv');
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return lines.slice(1).map((ln) => {
    const [name, home, label, created, kind] = ln.split('\t');
    return { name, home, label, created, kind };
  }).filter((p) => p.name && p.home);
}

function emailOf(home) {
  // 以应用账户页实际登录的账号为准。
  try {
    const s = JSON.parse(fs.readFileSync(path.join(home, '.config', 'Antigravity', 'app_storage.json'), 'utf8'));
    const v = s && s['agy.onboarding.lastLoginUsername'];
    if (v) return String(v);
  } catch { /* 没有该文件就返回 null */ }
  return null;
}

function runState(name) {
  const f = path.join(ROOT, 'run', `${name}.json`);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

    // 每个 HOME 自己的 DevToolsActivePort 就是该实例的活体信标：端口在听 = 实例在跑。
    function cdpPortOf(home) {
      try {
        const p = fs.readFileSync(path.join(home, '.config', 'Antigravity', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
        return p || null;
      } catch { return null; }
    }

    function probeCdp(port, timeout = 400) {
      return new Promise((resolve) => {
        if (!port) return resolve(false);
        const s = net.connect({ host: '127.0.0.1', port: Number(port) });
        const done = (v) => { try { s.destroy(); } catch { /* ignore */ } resolve(v); };
        s.setTimeout(timeout, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
      });
    }

    function browserWs(port) {
      return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port: Number(port), path: '/json/version', timeout: 1500 }, (res) => {
          let b = ''; res.setEncoding('utf8');
          res.on('data', (c) => { b += c; });
          res.on('end', () => { try { resolve(JSON.parse(b).webSocketDebuggerUrl || null); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
      });
    }

    // 关掉不是 agprof 启动的外部实例：Browser.close 等同关窗口，走应用自己的退出流程。
    async function closeViaCdp(port) {
      const wsUrl = await browserWs(port);
      if (!wsUrl) return { ok: false, reason: 'no_devtools' };
      return new Promise((resolve) => {
        let ws;
        try { ws = new WebSocket(wsUrl); } catch { return resolve({ ok: false, reason: 'ws_failed' }); }
        const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } resolve({ ok: true, reason: 'timeout' }); }, 6000);
        ws.onclose = () => { clearTimeout(timer); resolve({ ok: true, reason: 'closed' }); };
        ws.onerror = () => { clearTimeout(timer); resolve({ ok: false, reason: 'ws_error' }); };
        ws.onopen = () => { try { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch { /* ignore */ } };
      });
    }

    async function waitPortClosed(port, ms = 12000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (!(await probeCdp(port, 300))) return true;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    }

function activeName() {
  const f = path.join(ROOT, 'run', 'active');
  try {
    const n = fs.readFileSync(f, 'utf8').trim();
    const st = runState(n);
    return st && alive(st.pid) ? n : null;
  } catch { return null; }
}

async function profilesPayload() {
      const tracked = activeName();
      const profiles = [];
      for (const p of registry()) {
        const st = runState(p.name);
        const port = cdpPortOf(p.home);
        const trackedRun = !!(st && alive(st.pid));
        const running = trackedRun || (await probeCdp(port));
        profiles.push({
          name: p.name, label: p.label, kind: p.kind, home: p.home,
          email: emailOf(p.home),
          running,
          pid: trackedRun ? st.pid : null,
          cdpPort: running ? (st && st.cdpPort) || port : null,
        });
      }
      const liveName = profiles.find((x) => x.running)?.name || null;
      const active = tracked && profiles.some((x) => x.name === tracked && x.running) ? tracked : liveName;
      profiles.forEach((x) => { x.active = x.name === active; });
      return { ok: true, active, daemon: { pid: process.pid, port: PORT }, profiles };
    }

    function runAgprof(argv) {
  return new Promise((resolve) => {
    execFile(AGPROF, argv, {
      env: { ...process.env, AGPROF_ROOT: ROOT },
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => resolve({
      ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout),
      stderr: String(stderr) || (err ? String(err.message) : ''),
    }));
  });
}

// agprof status 的 TSV：name\tpid\tcdp\tactive\thome；pid 为 '-' 表示没在跑。
// 用途：run/active 为空但确实有实例在跑时（例如用户用系统原图标启动 main），
// 不能盲目 launch，否则会出现两个实例同时写同一份会话库。契约：README.md §6
async function runningNames() {
  const r = await runAgprof(['status']);
  if (!r.ok) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => l.split('\t'))
    .filter((c) => c[0] && c[1] && c[1] !== '-').map((c) => c[0]);
}

// ── 令牌快照（RT 直换）─────────────────────────────────────────────────────────
// 契约：README.md §4。Antigravity 2.41.2 的 language_server 只读 legacy 条目
// （service=gemini username=antigravity）；unified 条目仅作读取兜底并在写入前
// 备份清除；agprof 始终把目标快照写进 legacy 条目；tokens/<email>.json 是快照。
const TOKENS_DIR = path.join(ROOT, 'tokens');
const KEYRING_SERVICE = 'gemini';
const KEYRING_USER = 'antigravity';
const KEYRING_UNIFIED_USER = 'antigravity-unified';
const KEYRING_UNIFIED_LABEL = "Password for 'antigravity-unified' on 'gemini'";
const KEYRING_LABEL = "Password for 'antigravity' on 'gemini'";
const TOKEN_REFRESH_SKEW_MS = 120000; // 2 分钟内到期即预刷新
const UNIFIED_BACKUPS_DIR = path.join(ROOT, 'unified-backups');
const NO_PROXY_LIST = 'localhost,127.0.0.1,::1,10.0.0.0/8,10.52.0.0/16,172.16.0.0/12,192.168.0.0/16';

// config.env 由 install.sh 生成；fixture root 没有这个文件时走默认值。
function readConfigEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(ROOT, 'config.env'), 'utf8').split('\n')) {
      if (!line || line.trim().startsWith('#')) continue;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* 无 config.env */ }
  return out;
}
const CONFIG = readConfigEnv();
const APP_PATTERN = process.env.AGPROF_APP_PATTERN || CONFIG.AGPROF_APP_PATTERN || '/opt/antigravity/antigravity';
const APP_BIN = process.env.AGPROF_BIN || CONFIG.AGPROF_BIN || path.join(os.homedir(), '.local', 'opt', 'antigravity', 'antigravity');
const APP_PROXY = process.env.AGPROF_PROXY || CONFIG.AGPROF_PROXY || '';
const OAUTH_TOKEN_URL = process.env.AGPROF_OAUTH_TOKEN_URL || CONFIG.AGPROF_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
// OAuth 客户端凭据不随仓库分发：从环境变量或 config.env 读取（缺失时刷新返回 refresh_failed/oauth_client_not_configured）。
function oauthClient(prefix) {
  return {
    clientId: process.env[`AGPROF_OAUTH_${prefix}_CLIENT_ID`] || CONFIG[`AGPROF_OAUTH_${prefix}_CLIENT_ID`] || '',
    clientSecret: process.env[`AGPROF_OAUTH_${prefix}_CLIENT_SECRET`] || CONFIG[`AGPROF_OAUTH_${prefix}_CLIENT_SECRET`] || '',
  };
}
const OAUTH_CLIENTS = { unified: oauthClient('UNIFIED'), legacy: oauthClient('LEGACY') };

// systemd 单元的进程环境只有 HOME/PATH/DBUS 这一小撮；keyring 需要总线地址，缺了就补默认值。
function sessionEnv() {
  const env = { ...process.env };
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (!env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
  if (!env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  return env;
}

// 子进程统一出口：不抛异常，失败折成 {ok:false}；stdin 可选传入 Buffer（令牌走 stdin，不上命令行）。
function run(cmd, argv, { input = null, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(cmd, argv, { env: sessionEnv(), stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, code: -1, stdout: '', stderr: String(e.message || e) });
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } }, timeout);
    p.stdout.on('data', (c) => { stdout += c; });
    p.stderr.on('data', (c) => { stderr += c; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, stdout, stderr: String(e.message || e) }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code: code == null ? -1 : code, stdout, stderr }); });
    if (input != null) { try { p.stdin.end(input); } catch { /* ignore */ } }
  });
}

// 只读：keyring 指定条目的原文（含 access/refresh 令牌，绝不打印、绝不写日志）。
async function keyringRawOf(user) {
  const r = await run('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'username', user], { timeout: 15000 });
  if (!r.ok || !r.stdout.trim()) return null;
  return r.stdout;
}

async function keyringRaw() {
  return keyringRawOf(KEYRING_USER);
}

// 两条 keyring 条目里选 expiry 更新的作为当前凭据；相同或无效时优先 legacy。
async function currentCredential() {
  const legacyRaw = await keyringRawOf(KEYRING_USER);
  const unifiedRaw = await keyringRawOf(KEYRING_UNIFIED_USER);
  const candidates = [];
  if (legacyRaw) {
    const snapshot = parseSnapshot(legacyRaw);
    if (snapshot) candidates.push({ raw: legacyRaw, snapshot, unified: false, exp: expiryMs(snapshot) });
  }
  if (unifiedRaw) {
    const snapshot = parseSnapshot(unifiedRaw);
    if (snapshot) candidates.push({ raw: unifiedRaw, snapshot, unified: true, exp: expiryMs(snapshot) });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.exp - a.exp) || (a.unified === b.unified ? 0 : (a.unified ? 1 : -1)));
  const best = candidates[0];
  return { raw: best.raw, snapshot: best.snapshot, unified: best.unified };
}

function expiryMs(snapshot) {
  const raw = snapshot && snapshot.token ? snapshot.token.expiry : null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? -Infinity : t;
}

async function clearKeyringUser(user) {
  const r = await run('secret-tool', ['clear', 'service', KEYRING_SERVICE, 'username', user], { timeout: 15000 });
  if (r.ok) return { ok: true };
  // secret-tool clear 对不存在的条目会非零退出；确认确实没有残留就算清干净。
  const lookup = await run('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'username', user], { timeout: 15000 });
  if (lookup.ok && !lookup.stdout.trim()) return { ok: true };
  return { ok: false, detail: (r.stderr || '').trim().slice(0, 200) || 'clear_failed' };
}

// unified 条目不属于语言服务器读取的主账号路径：先备份原文再清除，写入统一落到 legacy。
async function archiveAndClearUnified() {
  const r = await run('secret-tool', ['lookup', 'service', KEYRING_SERVICE, 'username', KEYRING_UNIFIED_USER], { timeout: 15000 });
  if (!r.ok || !r.stdout.trim()) return { ok: true, had: false };
  const raw = r.stdout;
  try {
    fs.mkdirSync(UNIFIED_BACKUPS_DIR, { recursive: true, mode: 0o700 });
    const stamp = Date.now();
    let file = path.join(UNIFIED_BACKUPS_DIR, `unified-${stamp}.json`);
    let counter = 0;
    while (fs.existsSync(file)) {
      counter += 1;
      file = path.join(UNIFIED_BACKUPS_DIR, `unified-${stamp}-${counter}.json`);
    }
    fs.writeFileSync(file, raw, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (e) {
    return { ok: false, detail: String((e && e.message) || e) };
  }
  const c = await run('secret-tool', ['clear', 'service', KEYRING_SERVICE, 'username', KEYRING_UNIFIED_USER], { timeout: 15000 });
  if (!c.ok) return { ok: false, detail: (c.stderr || '').trim().slice(0, 200) || 'clear_failed' };
  return { ok: true, had: true };
}

function parseSnapshot(raw) {
  try {
    const d = JSON.parse(raw);
    const t = d && d.token;
    if (!t || typeof t !== 'object') return null;
    return {
      json: d,
      token: t,
      email: d.id_token_email ? String(d.id_token_email) : null,
      expiry: t.expiry ? String(t.expiry) : null,
    };
  } catch { return null; }
}

async function currentEmail() {
  try {
    const cred = await currentCredential();
    return cred && cred.snapshot.email ? cred.snapshot.email : null;
  } catch { return null; }
}

function snapshotFile(email) {
  if (typeof email !== 'string' || !email) return null;
  // 文件名就是邮箱；只接受可当文件名的邮箱字符，挡掉路径穿越
  if (!/^[A-Za-z0-9][A-Za-z0-9._%+@=-]*$/.test(email) || email.includes('..')) return null;
  return path.join(TOKENS_DIR, `${email}.json`);
}

function readSnapshot(email) {
  const file = snapshotFile(email);
  if (!file) return null;
  try {
    const buf = fs.readFileSync(file);
    const raw = buf.toString('utf8');
    const s = parseSnapshot(raw);
    if (!s || !s.token.refresh_token) return null;
    return { ...s, raw, snapshot: s, buf, file, size: buf.length };
  } catch { return null; }
}

async function refreshTargetSnapshot(snap) {
  const snapshot0 = snap && (snap.snapshot || snap);
  const token = snapshot0 && snapshot0.token;
  if (!token) return { ok: false, error: 'refresh_failed', detail: 'invalid_response' };
  const exp = expiryMs(snapshot0);
  const needsRefresh = !token.access_token || !Number.isFinite(exp) || (exp - Date.now() <= TOKEN_REFRESH_SKEW_MS);
  if (!needsRefresh) return { ok: true, raw: snap.raw, snapshot: snapshot0, refreshed: false };
  const rt = token.refresh_token;
  if (!rt) return { ok: false, error: 'refresh_failed', detail: 'no_refresh_token' };
  const client = snap.json && snap.json.unified === true ? OAUTH_CLIENTS.unified : OAUTH_CLIENTS.legacy;
  if (!client.clientId || !client.clientSecret) return { ok: false, error: 'refresh_failed', detail: 'oauth_client_not_configured' };
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: rt,
  }).toString();
  let host = '';
  try { host = new URL(OAUTH_TOKEN_URL).hostname; } catch { host = ''; }
  const local = host === '127.0.0.1' || host === 'localhost';
  const argv = ['-sS', '--max-time', '20', '-X', 'POST',
    '-H', 'Content-Type: application/x-www-form-urlencoded',
    '--data-binary', '@-', '-w', '\n%{http_code}'];
  if (local) argv.push('--noproxy', '*');
  else if (APP_PROXY) argv.push('--proxy', APP_PROXY);
  argv.push(OAUTH_TOKEN_URL);
  const r = await run('curl', argv, { input: Buffer.from(form, 'utf8'), timeout: 25000 });
  const out = r.stdout || '';
  const nl = out.lastIndexOf('\n');
  const status = nl >= 0 ? Number(out.slice(nl + 1).trim()) : NaN;
  const body = nl >= 0 ? out.slice(0, nl) : out;
  if (!Number.isFinite(status) || (!r.ok && status === 0)) {
    return { ok: false, error: 'refresh_failed', detail: 'network_error' };
  }
  if (status !== 200) return { ok: false, error: 'refresh_failed', detail: `http_${status}` };
  let resp;
  try { resp = JSON.parse(body); } catch { return { ok: false, error: 'refresh_failed', detail: 'invalid_response' }; }
  const access = resp && typeof resp.access_token === 'string' ? resp.access_token : '';
  if (!access) return { ok: false, error: 'refresh_failed', detail: 'invalid_response' };
  const newJson = JSON.parse(JSON.stringify(snap.json));
  newJson.token.access_token = access;
  const expiresIn = Number(resp.expires_in);
  const ttlSec = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  newJson.token.expiry = new Date(Date.now() + ttlSec * 1000).toISOString();
  if (typeof resp.refresh_token === 'string' && resp.refresh_token) newJson.token.refresh_token = resp.refresh_token;
  const raw = JSON.stringify(newJson);
  try {
    fs.mkdirSync(TOKENS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(snap.file, raw, { mode: 0o600 });
    fs.chmodSync(snap.file, 0o600);
  } catch { return { ok: false, error: 'refresh_failed', detail: 'write_failed' }; }
  const snapshot = parseSnapshot(raw);
  if (!snapshot) return { ok: false, error: 'refresh_failed', detail: 'invalid_response' };
  return { ok: true, raw, snapshot, refreshed: true };
}

function persistSnapshot(email, raw) {
  const file = snapshotFile(email);
  if (!file) return { ok: false };
  try {
    fs.mkdirSync(TOKENS_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, Buffer.from(raw, 'utf8'), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return { ok: true, file, size: Buffer.byteLength(raw, 'utf8') };
  } catch { return { ok: false }; }
}

function listAccounts(current) {
  let names = [];
  try { names = fs.readdirSync(TOKENS_DIR).filter((n) => n.endsWith('.json')); } catch { return []; }
  const rows = [];
  for (const name of names) {
    let buf, st;
    try {
      buf = fs.readFileSync(path.join(TOKENS_DIR, name));
      st = fs.statSync(path.join(TOKENS_DIR, name));
    } catch { continue; }
    const s = parseSnapshot(buf.toString('utf8'));
    if (!s) continue;
    const email = s.email || name.replace(/\.json$/, '');
    if (!email) continue;
    rows.push({ email, savedAt: Math.round(st.mtimeMs), expiry: s.expiry, size: st.size, current: !!current && email === current });
  }
  rows.sort((a, b) => b.savedAt - a.savedAt || a.email.localeCompare(b.email));
  return rows;
}

async function appPids() {
  const r = await run('pgrep', ['-f', APP_PATTERN], { timeout: 5000 });
  if (!r.ok) return [];
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s))
    .map(Number).filter((pid) => pid !== process.pid);
}

async function waitNoApp(ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!(await appPids()).length) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function storeKeyring(buf, unified = false) {
  const user = unified ? KEYRING_UNIFIED_USER : KEYRING_USER;
  const label = unified ? KEYRING_UNIFIED_LABEL : KEYRING_LABEL;
  const r = await run('secret-tool', ['store', '--label', label,
    'service', KEYRING_SERVICE, 'username', user], { input: buf, timeout: 15000 });
  return r.ok ? { ok: true } : { ok: false, detail: (r.stderr || '').trim().slice(0, 200) };
}

// 应用必须活在 agprof-inject.service 的 cgroup 之外：否则本单元一重启就把应用连坐杀掉。
// systemd-run --user 起一个 transient service，图形会话变量由 user manager 继承。
async function launchApp() {
  const unit = `agprof-agy-${Date.now()}`;
  const socks = APP_PROXY ? APP_PROXY.replace(/^http:/, 'socks5:') : '';
  const argv = ['--user'];
  if (APP_PROXY) {
    for (const kv of [`http_proxy=${APP_PROXY}`, `https_proxy=${APP_PROXY}`, `all_proxy=${socks}`, `no_proxy=${NO_PROXY_LIST}`]) {
      argv.push('--setenv', kv);
    }
  }
  argv.push('--unit', unit, '--collect', '--quiet', '--description=antigravity (agprof RT switch)', APP_BIN);
  if (APP_PROXY) argv.push(`--proxy-server=${APP_PROXY}`);
  argv.push('--remote-debugging-port=0');
  const r = await run('systemd-run', argv, { timeout: 20000 });
  if (!r.ok) {
    // 退化路径：没有 systemd-run 时至少用 setsid 脱离本会话（cgroup 仍在单元内，是已知代价）
    const env = sessionEnv();
    if (APP_PROXY) {
      Object.assign(env, { http_proxy: APP_PROXY, https_proxy: APP_PROXY, all_proxy: socks, no_proxy: NO_PROXY_LIST });
    }
    const spawnArgs = ['nohup', APP_BIN];
    if (APP_PROXY) spawnArgs.push(`--proxy-server=${APP_PROXY}`);
    spawnArgs.push('--remote-debugging-port=0');
    try {
      const child = spawn('setsid', spawnArgs, { env, detached: true, stdio: 'ignore' });
      child.unref();
    } catch { /* 下面统一判 launch_failed */ }
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if ((await appPids()).length) return { ok: true, unit };
    await new Promise((res) => setTimeout(res, 300));
  }
  return { ok: false, detail: (r.stderr || r.stdout || '启动后未见 antigravity 进程').trim().slice(0, 300) };
}

let switching = null;

// POST /switch：刷新目标快照 → 退出应用 → 清 unified → 把目标原文写进 legacy 条目并重启。顺序固定，且绝不 SIGKILL。
async function switchByEmail(email) {
  const snap = readSnapshot(email);
  if (!snap) return { status: 400, body: { ok: false, error: 'no_token' } };
  const current = await currentEmail();
  if (current && current === email) return { status: 409, body: { ok: false, error: 'already_current', current } };
  if (switching) return { status: 409, body: { ok: false, error: 'switch_in_progress', target: switching } };
  switching = email;
  try {
    const refreshed = await refreshTargetSnapshot(snap);
    if (!refreshed.ok) return { status: 502, body: { ok: false, error: 'refresh_failed', detail: refreshed.detail } };
    // 切走前先把当前活动条目（应用刷新后的最新令牌/轮换后的 refresh_token）落盘，避免旧快照反写丢登录态。
    const cred = await currentCredential();
    if (cred && cred.snapshot && cred.snapshot.email && cred.snapshot.token.refresh_token) {
      persistSnapshot(cred.snapshot.email, cred.raw);
    }
    const pids = await appPids();
    if (pids.length) {
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* 已经退出 */ } }
      if (!(await waitNoApp(20000))) return { status: 500, body: { ok: false, error: 'quit_timeout' } };
    }
    const cleared = await archiveAndClearUnified();
    if (!cleared.ok) return { status: 500, body: { ok: false, error: 'unified_clear_failed', detail: cleared.detail } };
    const stored = await storeKeyring(Buffer.from(refreshed.raw, 'utf8'), false);
    if (!stored.ok) return { status: 500, body: { ok: false, error: 'store_failed', detail: stored.detail } };
    const launched = await launchApp();
    if (!launched.ok) return { status: 500, body: { ok: false, error: 'launch_failed', detail: launched.detail } };
    return { status: 200, body: { ok: true, email, restarted: true } };
  } finally {
    switching = null;
  }
}

// POST /save：把当前凭据原文写成 tokens/<email>.json（0600），并镜像到 legacy 条目、备份清空 unified。
async function saveCurrent() {
  const cred = await currentCredential();
  if (!cred) return { status: 409, body: { ok: false, error: 'no_current_token' } };
  const s = cred.snapshot;
  if (!s || !s.email || !s.token.refresh_token) return { status: 409, body: { ok: false, error: 'no_current_token' } };
  const saved = persistSnapshot(s.email, cred.raw);
  if (!saved.ok) return { status: 500, body: { ok: false, error: 'write_failed' } };
  const stored = await storeKeyring(Buffer.from(cred.raw, 'utf8'), false);
  if (!stored.ok) return { status: 500, body: { ok: false, error: 'store_failed', detail: stored.detail } };
  const cleared = await archiveAndClearUnified();
  if (!cleared.ok) return { status: 500, body: { ok: false, error: 'unified_clear_failed', detail: cleared.detail } };
  return { status: 200, body: { ok: true, email: s.email, size: saved.size } };
}


    const PORT = Number(opt('--port', process.env.AGPROF_DAEMON_PORT || '0')) ||
  Number((fs.existsSync(PORT_FILE) ? fs.readFileSync(PORT_FILE, 'utf8').trim() : '')) || 47831;

function authorized(req, url) {
  const h = req.headers['authorization'] || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const q = url.searchParams.get('token') || '';
  return bearer === TOKEN || q === TOKEN;
}

function json(res, status, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }
  if (url.pathname === '/health') return json(res, 200, { ok: true, pid: process.pid, port: PORT, version: '0.1.0' });
  if (!authorized(req, url)) return json(res, 401, { ok: false, error: 'unauthorized' });

  if (req.method === 'GET' && url.pathname === '/profiles') return json(res, 200, await profilesPayload());
  if (req.method === 'GET' && url.pathname === '/accounts') {
    let current = null;
    try { current = await currentEmail(); } catch { current = null; }
    return json(res, 200, { ok: true, current, accounts: listAccounts(current) });
  }
  if (req.method === 'POST' && url.pathname === '/switch') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
      let email = url.searchParams.get('email');
      if (!email) {
        try { const b = JSON.parse(body || '{}'); if (b && b.email) email = String(b.email); } catch { /* 非 JSON 就当没带 */ }
      }
      if (!email) return json(res, 400, { ok: false, error: 'missing_email' });
      const r = await switchByEmail(String(email).trim());
      return json(res, r.status, r.body);
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/save') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', async () => {
      const r = await saveCurrent();
      return json(res, r.status, r.body);
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/stop') {
    const from = activeName();
    if (!from) return json(res, 200, { ok: true, stopped: null });
    const r = await runAgprof(['stop', from]);
    return json(res, r.ok ? 200 : 500, { ok: r.ok, stopped: from, stderr: r.stderr });
  }
  return json(res, 404, { ok: false, error: 'not_found', path: url.pathname });
});

// 启动时不动 keyring：应用当前可能正用 unified 或 legacy 条目，切换时刷新目标并只写 legacy 条目。
server.listen(PORT, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(PORT_FILE, String(port) + '\n', { mode: 0o600 });
  fs.mkdirSync(LOG_DIR, { recursive: true });
  console.log(`agprofd listening on 127.0.0.1:${port} (root=${ROOT})`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    try { fs.unlinkSync(PORT_FILE); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
