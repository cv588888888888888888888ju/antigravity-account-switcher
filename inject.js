#!/usr/bin/env node
/**
 * agprof 注入器：向「当前 agprof 账号实例」的 设置→账户 页注入「切换账号」区块。
 * 契约：README.md §5
 *   - 只连 <home>/.config/Antigravity/DevToolsActivePort 指向的 127.0.0.1 端口（不碰别的实例）
 *   - 页面脚本 ui/agprof-ui.js，配置通过 window.__AGPROF__ 注入
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const SELF_DIR = path.dirname(new URL(import.meta.url).pathname);
const ROOT = opt('--root', process.env.AGPROF_ROOT || SELF_DIR);
const ONCE = has('--once');
const VERBOSE = has('--verbose');

function die(msg, code = 2) { console.error('agprof-inject: ' + msg); process.exit(code); }

function registryRows() {
  const f = path.join(ROOT, 'profiles.tsv');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').slice(1).filter(Boolean).map((l) => {
    const [name, home, label, created, kind] = l.split('\t');
    return { name, home, label, kind };
  }).filter((p) => p.name && p.home);
}

function activeName() {
  try {
    const n = fs.readFileSync(path.join(ROOT, 'run', 'active'), 'utf8').trim();
    const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'run', `${n}.json`), 'utf8'));
    try { process.kill(st.pid, 0); return n; } catch { return null; }
  } catch { return null; }
}

// 兜底：用户可能仍用系统原图标启动（不在 agprof 的 run 状态里）。
// 只认 argv[0] 是 antigravity 且不是 --type= 子进程的主进程；有 --user-data-dir 就用它反推 HOME。
// 注意：Chromium 会把进程标题写回 argv 内存块，NUL 分隔符可能被空格顶掉
// （本机实测副本实例 /proc/<pid>/cmdline 只剩 1 个 NUL、参数之间是空格），
// 所以不能直接按 NUL 取 argv[0]，要先按空格再取首段。
function runningInstanceHome() {
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((d) => /^[0-9]+$/.test(d)); } catch { return null; }
  const fixed = registryRows().find((p) => p.kind === 'fixed');
  for (const pid of pids) {
    let raw = '';
    try { raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (!raw) continue;
    const argv0 = (raw.split('\0')[0] || '').split(' ')[0];
    if (path.basename(argv0) !== 'antigravity') continue;
    if (raw.includes('--type=')) continue;
    if (raw.includes('--import=') || raw.includes('language_server')) continue;
    const m = raw.match(/--user-data-dir=(\S+)/);
    if (m) {
      const h = m[1].replace(/\/\.config\/Antigravity\/?$/, '');
      if (h) return { home: h, pid: Number(pid) };
    } else if (fixed) {
      return { home: fixed.home, pid: Number(pid) };
    }
  }
  return null;
}
function resolveHomeEx() {
  const explicit = opt('--home', '');
  if (explicit) return { home: explicit, via: '--home' };
  const prof = opt('--profile', '');
  if (prof) {
    const row = registryRows().find((p) => p.name === prof);
    if (!row) die(`profile 不存在：${prof}`, 2);
    return { home: row.home, via: '--profile' };
  }
  const a = activeName();
  if (a) {
    const row = registryRows().find((p) => p.name === a);
    if (row) return { home: row.home, via: 'run/active' };
  }
  const inst = runningInstanceHome();
  if (inst) return { home: inst.home, via: 'proc-scan', pid: inst.pid };
  // 常驻注入器允许「此刻没有实例」：取固定账号 HOME 占位；真正挂载时每轮由 candidates() 重新定位。
      const fixedRow = registryRows().find((p) => p.kind === 'fixed');
      if (fixedRow) return { home: fixedRow.home, via: 'fixed-fallback' };
      return { home: process.env.HOME || '/root', via: 'env-fallback' };
}

const RESOLVED = resolveHomeEx();
const HOME = RESOLVED.home;
const PORT_FILE = path.join(HOME, '.config', 'Antigravity', 'DevToolsActivePort');
const UI_FILE = path.join(SELF_DIR, 'ui', 'agprof-ui.js');

function cdpPort() {
  const explicit = opt('--port', '');
  if (explicit) return explicit;
  try {
    const p = fs.readFileSync(PORT_FILE, 'utf8').split('\n')[0].trim();
    return p || null;
  } catch { return null; }
}

function daemonConfig() {
  const portFile = path.join(ROOT, 'daemon', 'port');
  const tokenFile = path.join(ROOT, 'daemon', 'token');
  let port = '';
  let token = '';
  try { port = fs.readFileSync(portFile, 'utf8').trim(); } catch { /* daemon 未启动 */ }
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* daemon 未启动 */ }
  return { daemonUrl: port ? `http://127.0.0.1:${port}` : 'http://127.0.0.1:0', token };
}

function listTargets(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: Number(port), path: '/json/list', timeout: 3000 }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve([]); } });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

function pickPage(targets) {
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const loopback = pages.filter((t) => {
    try {
      const u = new URL(t.url || '');
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname === '127.0.0.1';
    } catch { return false; }
  });
  if (!loopback.length) return null;
  const titled = loopback.filter((t) => (t.title || '').includes('Antigravity'));
  return (titled.length ? titled : loopback).pop();
}

function makeScript(profileName) {
  const cfg = { ...daemonConfig(), profile: profileName };
  const ui = fs.readFileSync(UI_FILE, 'utf8');
  return `window.__AGPROF__ = ${JSON.stringify(cfg)};\n${ui}`;
}

async function attach(port, profileName) {
  const targets = await listTargets(port);
  const page = pickPage(targets);
  if (!page) return { ok: false, reason: 'no_page_target' };
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const state = { ws, id: 0, pending: new Map(), page };
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && state.pending.has(m.id)) { state.pending.get(m.id)(m); state.pending.delete(m.id); }
  };
  state.send = (method, params = {}) => new Promise((resolve) => {
    const i = ++state.id; state.pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await state.send('Runtime.enable');
  await state.send('Page.enable');
  const source = makeScript(profileName);
  await state.send('Page.addScriptToEvaluateOnNewDocument', { source });
  const r = await state.send('Runtime.evaluate', { expression: source, returnByValue: true });
  if (VERBOSE) console.error('[agprof-inject] attached', page.url, JSON.stringify(r.result && r.result.exceptionDetails || ''));
  return { ok: true, state, page };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(port, profileName) {
  const res = await attach(port, profileName);
  if (!res.ok) return res;
  await sleep(400);
  const r = await res.state.send('Runtime.evaluate', {
    expression: "JSON.stringify({found: !!document.querySelector('#agprof-switch'), host: (function(){var n=document.getElementById('agprof-switch');return n&&n.parentElement?n.parentElement.id||n.parentElement.className:'none';})(), url: location.href.slice(0, 120)})",
    returnByValue: true,
  });
  try { res.state.ws.close(); } catch {}
  const v = r.result && r.result.result && r.result.result.value;
  return { ok: true, probe: v ? JSON.parse(v) : null };
}

function cdpPortOfHome(home) {
      try {
        const v = fs.readFileSync(path.join(home, '.config', 'Antigravity', 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
        return v || null;
      } catch { return null; }
    }

    // 切号会换 HOME：每轮重新找「当前活着的实例」，而不是启动时把 HOME 钉死。
    function candidates() {
      const rows = registryRows();
      const out = rows.map((r) => ({ name: r.name, home: r.home }));
      if (!rows.some((r) => r.kind === 'fixed') && process.env.HOME) out.push({ name: 'default', home: process.env.HOME });
      return out.map((c) => {
        const pf = path.join(c.home, '.config', 'Antigravity', 'DevToolsActivePort');
        let mtime = 0;
        try { mtime = fs.statSync(pf).mtimeMs; } catch { /* 该账号起过没有 */ }
        return { ...c, port: cdpPortOfHome(c.home), mtime };
      }).filter((c) => c.port).sort((a, b) => b.mtime - a.mtime);
    }

    async function main() {
      if (ONCE) {
        const c = candidates()[0];
        if (!c) { console.log(JSON.stringify({ ok: false, reason: 'no_instance' })); process.exit(3); }
        const r = await probe(c.port, c.name);
        if (!r.ok) { console.log(JSON.stringify({ ok: false, port: c.port, reason: r.reason })); process.exit(3); }
        console.log(JSON.stringify({ ok: true, port: c.port, home: c.home, name: c.name, ...r.probe }));
        process.exit(r.probe && r.probe.found ? 0 : 4);
      }

      // 常驻：实例没起就等，实例换了（切号）就重新挂；页面刷新会换 target，靠 readyState 重连。
      let live = null, livePort = null;
      for (;;) {
        const c = candidates()[0];
        if (!c) { live = null; livePort = null; await sleep(2000); continue; }
        if (!live || live.ws.readyState !== 1 || livePort !== c.port) {
          try {
            const r = await attach(c.port, c.name);
            live = r.ok ? r.state : null;
            livePort = r.ok ? c.port : null;
          } catch { live = null; livePort = null; }
        } else {
          try { await live.send('Runtime.evaluate', { expression: 'window.__AGPROF_UI__ && window.__AGPROF_UI__.remount()' }); }
          catch { live = null; livePort = null; }
        }
        await sleep(2000);
      }
    }

    main().catch((e) => { console.error('agprof-inject: ' + String(e && e.stack || e)); process.exitCode = 1; });
    